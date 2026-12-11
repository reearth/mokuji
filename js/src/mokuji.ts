// A Mokuji reader for browsers, workers and Node, with no dependencies.
//
// This is the third implementation of SPEC.md, after the Rust one and the
// Python fixture builder, and the first written against a transport the format
// was designed for rather than a file already in memory. If it reads what the
// others wrote, the specification survives contact with a third reader.
//
// It bundles no decompressor. The required codec is raw deflate precisely so
// that a page can use DecompressionStream and stay this small.

import { MokujiError, NoColumnError } from "./errors.js";
import { checkManifest, parseManifest, within, type Manifest } from "./manifest.js";
import { SPLITTERS, TOKENIZERS, type Normalize } from "./tokenizers.js";

const MAGIC = "MOKUJI\u0000\u0000";
/** The magic of files written before it lost its version, which a 0.x reader
 * still reads (SPEC.md Appendix A). Nothing writes it. */
const MAGIC_V0 = "MOKUJIv0";
const HEADER_LEN = 64;
const SECTION_ENTRY_LEN = 24;

const FLAG_HAS_PAYLOAD = 1 << 1;
const FLAG_HAS_FREQS = 1 << 2;
const FLAG_HAS_POSITIONS = 1 << 3;

// A dictionary entry's `postings_len` when it states its postings itself
// (SPEC.md §5.3.4). No run is this short.
const IMPLIED = 0;
const INLINE = 1;

const SECTION = {
  META: 0x0001,
  DIGEST: 0x0002,
  TERM_INDEX: 0x0010,
  TERM_BLOCKS: 0x0011,
  TERM_BLOCK_OFFSETS: 0x0012,
  COMPLETIONS: 0x0013,
  POSTINGS: 0x0020,
  PAYLOAD: 0x0030,
  PAYLOAD_OFFSETS: 0x0031,
  DOC_LENGTHS: 0x0032,
  DOC_ATTRIBUTES: 0x0033,
  PAYLOAD_OFFSET_INDEX: 0x0034,
  PAYLOAD_OFFSET_CHUNKS: 0x0035,
  POSITIONS: 0x0060,
} as const;

// Section identifiers (SPEC.md §5), for a caller that reads a section of its
// own or writes one. The same names the Go module exports.
export const SECTION_META = SECTION.META;
export const SECTION_DIGEST = SECTION.DIGEST;
export const SECTION_TERM_INDEX = SECTION.TERM_INDEX;
export const SECTION_TERM_BLOCKS = SECTION.TERM_BLOCKS;
export const SECTION_TERM_BLOCK_OFFSETS = SECTION.TERM_BLOCK_OFFSETS;
export const SECTION_COMPLETIONS = SECTION.COMPLETIONS;
export const SECTION_POSTINGS = SECTION.POSTINGS;
export const SECTION_PAYLOAD = SECTION.PAYLOAD;
export const SECTION_PAYLOAD_OFFSETS = SECTION.PAYLOAD_OFFSETS;
export const SECTION_DOC_LENGTHS = SECTION.DOC_LENGTHS;
export const SECTION_DOC_ATTRIBUTES = SECTION.DOC_ATTRIBUTES;
export const SECTION_PAYLOAD_OFFSET_INDEX = SECTION.PAYLOAD_OFFSET_INDEX;
export const SECTION_PAYLOAD_OFFSET_CHUNKS = SECTION.PAYLOAD_OFFSET_CHUNKS;
export const SECTION_POSITIONS = SECTION.POSITIONS;

/** The first section identifier an application may use (SPEC.md §5.2), as
 * the writer's `SECTION_APPLICATION_MIN` says. */
const APPLICATION_MIN = 0x8000;

const CODEC_RAW = 0;
const CODEC_DEFLATE = 1;

/** The digest section's length: the algorithm, then 32 bytes (SPEC.md §5.9). */
const DIGEST_LEN = 33;
/** The digest algorithm SHA-256, the one this version defines. */
const DIGEST_SHA2_256 = 1;

const PAYLOAD_OPAQUE = 0;
const PAYLOAD_DELTA_INTS = 1;

// --- types ----------------------------------------------------------------

/**
 * Where a file's bytes come from: anything that returns a range of them.
 *
 * A URL string makes the reader fetch ranges itself. A `Blob` (a `File` from a
 * page, `openAsBlob(path)` in Node) is read a slice at a time, so a file on
 * disk is searched without being loaded and without a network. An object lets
 * the caller decide — an R2 binding and an edge cache in a worker — while the
 * reader counts what was asked for either way.
 */
export interface Source {
  read(offset: number, length: number): Promise<Uint8Array> | Uint8Array;
  /** The file's length in bytes, if the source knows it: offsets are then
   * checked against it, and the opening read is sized to the file. Read
   * before the opening read and again after it, so a source that learns the
   * length from its first answer may say it then. Without it, a short
   * opening read is refused, since nothing says the file ends there. */
  size?: number;
}

/** Whether `source` is a Blob, in a runtime that has them (every current one). */
function isBlob(source: unknown): source is Blob {
  return typeof Blob !== "undefined" && source instanceof Blob;
}

/** How to open a file. */
export interface OpenOptions {
  /** Hold the whole term dictionary, compressed, and decompress one block per
   * lookup instead of fetching it: one more read when opening, or none where
   * the opening read already reached it; the dictionary's stored size in
   * memory; and no read for a term lookup after (SPEC.md §4.2). */
  residentDictionary?: boolean;
  /** In a file whose payload offsets are in chunks (SPEC.md §5.5.1a), read
   * every chunk when opening, in one read, and hold them: a query then costs
   * what it would with resident offsets. Nothing to do in a file whose
   * offsets are resident. */
  residentPayloadOffsets?: boolean;
  /** What fetches a URL in place of the global `fetch`: to add headers or
   * credentials, or to stand in for a server in a test. */
  fetch?: typeof fetch;
  /** The file's length as the caller expects it, such as a manifest's
   * `length`, for a source that cannot say it before the first read, as a URL
   * cannot; one shorter than a header is ignored. The opening read is sized
   * to it, as to a known length. Nothing else trusts it: offsets are checked
   * against what the source says, and a read that comes back short of it is
   * refused unless the source says the file is that long. */
  expectedLength?: number;
}

/** What a query cost, so a page can show it rather than claim it. */
export interface Stats {
  requests: number;
  bytes: number;
}

/** One range request, as reported to `onRequest`. */
export interface RequestInfo {
  offset: number;
  length: number;
}

/** A value the metadata section can hold (SPEC.md §6). */
export type CborValue =
  | number
  | string
  | boolean
  | null
  | Uint8Array
  | CborValue[]
  | { [key: string]: CborValue };

/** One dictionary entry (SPEC.md §5.3.4). */
export interface TermEntry {
  term: Uint8Array;
  termId: number;
  docFreq: number;
  postingsOffset: number;
  /** Bytes of the postings section the term's run occupies: zero when the
   * entry states its postings itself, implied or inline. */
  postingsLength: number;
  /** The postings, when the entry carries them inline. */
  inline?: Postings;
  positionsOffset?: number;
  positionsLength?: number;
}

/** One term's postings: ascending document IDs and their frequencies. */
export interface Postings {
  docs: number[];
  freqs: number[];
}

/** One artifact an index was derived from, as its metadata records it (SPEC.md §6). */
/** The writer a file records, and the parameters it was built with
 * (SPEC.md §6). */
export interface Generator {
  name: string | null;
  version: string | null;
  /** Every build parameter, by name. A pipeline may record its own here,
   * beside the writer's, and check them when it opens the file. */
  params: Record<string, CborValue>;
}

/** Which conventions a file's terms and payload follow (SPEC.md §6,
 * PROFILES.md): what lets a reader written by someone else answer the
 * question the file was built for. It adds meaning, and changes nothing about
 * how the file is read. */
export interface Profile {
  /** Identifier from the profile registry. */
  id: string;
  /** The profile's parameters. */
  params: { [key: string]: CborValue };
}

export interface Provenance {
  /** `<algorithm>:<lowercase hex>`. */
  contentHash: string;
  /** Where it can be obtained. */
  uri: string | null;
  /** When the builder obtained it, RFC 3339. */
  retrieved: string | null;
  /** When its publisher last changed it, RFC 3339 — how current the data is. */
  modified: string | null;
  /**
   * When the source is a Mokuji file this one names the documents of, the
   * file it was built against (SPEC.md §6.1): its digest, `sha2-256:<hex>`,
   * and its length in bytes. Null for any other source.
   */
  bound: { digest: string; length: number } | null;
}

/** One named column of per-document numbers (SPEC.md §5.8). */
export interface Column {
  name: string;
  scaleExponent: number;
  values: number[];
}

/** How `search` combines and ranks the terms of a query. */
export interface SearchOptions {
  /** How many results to return with their payload; ten without it. Zero is
   * asked for nothing, and `search` then reads nothing and matches nothing;
   * a negative limit is refused with a RangeError. `rank` does not use it. */
  limit?: number;
  /** The union of the terms rather than their intersection: what an n-gram
   * query wants, since a misspelling shares every gram but two. */
  any?: boolean;
  /** Fetch postings for only this many of the terms, the rarest, which the
   * dictionary says without reading any postings. Only with `any`, unless it
   * is at least the number of terms: an intersection needs every term, and
   * one that read only some would return documents lacking the rest, so
   * fewer is refused with a `MokujiError`. */
  probe?: number;
  /** BM25's `b`, from 0 to 1. Zero for a corpus whose long documents are its
   * good ones. */
  lengthNorm?: number;
  /** An attribute column added to each score as `ln(1 + value)`, a static
   * prior. A file without document lengths has no scores to add it to, so a
   * boost there is refused rather than ignored. */
  boost?: string;
  /** Keep only the documents this accepts, by document ID, before they are
   * ranked and before any payload is read, so that discarding a document costs
   * no payload. `matched` then counts what it kept. */
  filter?: (doc: number) => boolean;
  /** Require the terms at consecutive positions, in the order they were
   * typed; the file must carry positions. Tested after `filter`, at one read
   * per term whose postings were read. */
  phrase?: boolean;
}

/** Every document a set of terms matches, best first, and what finding them
 * read: the half of a search before any payload. */
export interface Ranking {
  /** Best first; null scores when the file carries no document lengths, in
   * document order. */
  ranked: { doc: number; score: number | null }[];
  /** The terms whose postings were read, with how many documents each names. */
  probed: { term: string; docFreq: number }[];
  /** Terms present but not read, because `probe` left them out. */
  skipped: number;
}

/** How payload comes with results: as text, as `payloadSpan` gives it, or as
 * the bytes stored, as `payloadBytes` gives them, at the same reads. Bytes are
 * refused for a file whose payload is integers. */
export type PayloadAs = "text" | "bytes";

/** The payload `PayloadAs` gives: a string for text, bytes for bytes. */
export type PayloadOf<P extends PayloadAs> = P extends "bytes" ? Uint8Array : string;

/** How payload comes with results; text unless asked. */
export interface PayloadOptions<P extends PayloadAs = PayloadAs> {
  payloadAs?: P;
}

/** @internal Refuses a limit, a need or a probe that is not zero or more (a
 * negative one, or NaN) before anything is read. A limit of zero is asked for
 * nothing, and every query that takes one answers it with nothing, at no
 * read. */
export function checkLimit(limit: number, what = "limit"): void {
  if (typeof limit !== "number") throw new TypeError(`${what} is a number, not ${String(limit)}`);
  if (!(limit >= 0)) throw new RangeError(`${what} is zero or more, not ${limit}`);
}

/** @internal Refuses what is neither, before anything is read. */
export function payloadAsOf(options: PayloadOptions | undefined): PayloadAs {
  const as = options?.payloadAs ?? "text";
  if (as !== "text" && as !== "bytes") throw new TypeError('payloadAs is "text" or "bytes"');
  return as;
}

/** What `search` found, and what deciding it took. */
export interface SearchResult<T = string> {
  /** The terms the query became. */
  terms: string[];
  /** The terms whose postings were read, with how many documents each names. */
  probed: { term: string; docFreq: number }[];
  /** Terms present but not read, because `probe` left them out. */
  skipped: number;
  /** Every document matched, best first. */
  matched: number;
  results: { doc: number; score: number | null; payload: T }[];
}

/** The completions section (SPEC.md §5.3.5), keyed by prefix bytes. */
export interface Completions {
  minTerms: number;
  maxSpan: number;
  docsPerEntry: number;
  entries: Map<string, number[]>;
}

interface Section {
  codec: number;
  offset: number;
  length: number;
}

// --- primitives -----------------------------------------------------------

function unzigzag(v: number): number {
  return v % 2 === 0 ? v / 2 : -(v + 1) / 2;
}

/** Writes `value * 10^exponent` in full, keeping the zeros the file claims. */
function scaled(value: bigint, exponent: number): string {
  if (exponent >= 0) return String(value) + "0".repeat(exponent);
  const digits = -exponent;
  const unit = 10n ** BigInt(digits);
  const sign = value < 0n ? "-" : "";
  const magnitude = value < 0n ? -value : value;
  return `${sign}${magnitude / unit}.${String(magnitude % unit).padStart(digits, "0")}`;
}

// How much to ask for when opening. The resident set is sized to be fetched in
// one request; this is a reader's guess at how large that is, not a property of
// the format. Where the file's length is known before the first read, the guess
// is a 256th of it, between 16 KiB and 256 KiB. No share fits every file: of
// 126 files measured, the resident set was a median 0.2% of those of a
// megabyte or more and over 7% of a tenth of them. Of the rules compared, a
// 256th took the least time, modelled on links of 20 to 100 ms a round trip
// (tools/opening-read.py). Where the length is not
// known, as for a URL before the first response, the guess is 256 KiB.
const OPEN_PREFIX = 256 * 1024;
const OPEN_PREFIX_MIN = 16 * 1024;

/** The opening read's length, for a file of `length` bytes if it is known. */
function openPrefixLength(length: number | undefined): number {
  if (length === undefined) return OPEN_PREFIX;
  return Math.min(length, Math.max(OPEN_PREFIX_MIN, Math.min(OPEN_PREFIX, Math.floor(length / 256))));
}

const utf8 = new TextDecoder();
/** For bytes the format says are UTF-8, where text decoded lossily is wrong:
 * a leading byte order mark is kept as the character it is, not dropped. */
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** Metadata text: lossy, as every reader decodes it, and with a leading byte
 * order mark kept, as the other readers keep it. */
const metaText = new TextDecoder("utf-8", { ignoreBOM: true });
const encoder = new TextEncoder();

// CBOR for the metadata section (SPEC.md §6). Every type is decoded, since a
// reader must tolerate keys it does not know, whatever they hold: integers of
// both signs, byte and text strings, arrays, maps, tagged values (as the value
// they tag), false, true, null, the other simple values (as null), and
// floats. Like the other readers this does not check that the encoding is
// canonical; a page wants to know where a file came from, and checking that
// it was written correctly is `mokuji verify`'s job.
//
// The section is untrusted (SPEC.md §8): every read is checked against the
// bytes there are, and a declared length or count against what the rest of
// the section could hold — each item takes at least a byte — before anything
// is sized by it, so that a few bytes cannot ask for gigabytes. Nesting is
// bounded as the Python reader bounds it.
function cbor(bytes: Uint8Array, pos = 0, depth = 0): [CborValue, number] {
  if (depth > 64) throw new MokujiError("metadata is nested too deeply");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const need = (n: number) => {
    if (pos + n > bytes.length) throw new MokujiError("truncated metadata");
  };
  need(1);
  const initial = bytes[pos]!;
  const major = initial >> 5;
  const small = initial & 0x1f;

  if (major === 7) {
    // Simple values and floats carry their value in the argument's bytes.
    if (small === 20) return [false, pos + 1];
    if (small === 21) return [true, pos + 1];
    // null, undefined, and every simple value CBOR leaves unassigned come
    // back as null, so that none of them can pass for an integer.
    if (small < 24) return [null, pos + 1];
    if (small === 24) {
      need(2);
      // A two-byte form of a value the one-byte form holds is not
      // well-formed (RFC 8949 §3.3).
      if (bytes[pos + 1]! < 32) throw new MokujiError("metadata uses a CBOR simple value in a form it may not take");
      return [null, pos + 2];
    }
    if (small === 25) {
      need(3);
      return [float16(view.getUint16(pos + 1)), pos + 3];
    }
    if (small === 26) {
      need(5);
      return [view.getFloat32(pos + 1), pos + 5];
    }
    if (small === 27) {
      need(9);
      return [view.getFloat64(pos + 1), pos + 9];
    }
    throw new MokujiError("metadata uses a reserved or indefinite CBOR simple value");
  }

  let argument: number;
  if (small < 24) [argument, pos] = [small, pos + 1];
  else if (small === 24) (need(2), ([argument, pos] = [bytes[pos + 1]!, pos + 2]));
  else if (small === 25) (need(3), ([argument, pos] = [view.getUint16(pos + 1), pos + 3]));
  else if (small === 26) (need(5), ([argument, pos] = [view.getUint32(pos + 1), pos + 5]));
  else if (small === 27) (need(9), ([argument, pos] = [Number(view.getBigUint64(pos + 1)), pos + 9]));
  else throw new MokujiError("metadata uses an indefinite or reserved length");

  const left = bytes.length - pos;
  switch (major) {
    case 0:
      return [argument, pos];
    case 1:
      return [-1 - argument, pos];
    case 2:
      if (argument > left) throw new MokujiError("truncated metadata");
      return [bytes.slice(pos, pos + argument), pos + argument];
    case 3:
      if (argument > left) throw new MokujiError("truncated metadata");
      return [metaText.decode(bytes.subarray(pos, pos + argument)), pos + argument];
    case 4: {
      if (argument > left) throw new MokujiError("truncated metadata");
      const items: CborValue[] = [];
      for (let i = 0; i < argument; i++) {
        const [item, next] = cbor(bytes, pos, depth + 1);
        items.push(item);
        pos = next;
      }
      return [items, pos];
    }
    case 5: {
      if (argument * 2 > left) throw new MokujiError("truncated metadata");
      const map: { [key: string]: CborValue } = {};
      for (let i = 0; i < argument; i++) {
        const [key, afterKey] = cbor(bytes, pos, depth + 1);
        const [value, afterValue] = cbor(bytes, afterKey, depth + 1);
        const name = String(key);
        // Defined, not assigned: assigning `__proto__` would set the map's
        // prototype instead of storing a key, and keys it does not hold
        // would then be found through it.
        if (name === "__proto__") {
          Object.defineProperty(map, name, { value, enumerable: true, writable: true, configurable: true });
        } else {
          map[name] = value;
        }
        pos = afterValue;
      }
      return [map, pos];
    }
    default:
      // 6: a tag, whose meaning this reader does not need; the value it tags.
      return cbor(bytes, pos, depth + 1);
  }
}

/** An IEEE 754 half-precision float, which DataView has no getter for. */
function float16(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? NaN : sign * Infinity;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

/** One CBOR item, decoded as the metadata section is (the types `CborValue`
 * names), with nothing after it: bytes left over are refused, as the Rust and
 * Python decoders refuse them. */
export function decodeCbor(bytes: Uint8Array): CborValue {
  if (bytes.length === 0) throw new MokujiError("no CBOR item");
  const [value, end] = cbor(bytes);
  if (end !== bytes.length) throw new MokujiError("trailing bytes after the CBOR item");
  return value;
}

/**
 * Payload offsets held in chunks (SPEC.md §5.5.1a): what the resident chunk
 * index says, and the chunks read so far.
 */
class OffsetChunks {
  readonly perChunk: number;
  readonly count: number;
  readonly blockCount: number;
  readonly codec: number;
  /** The payload section, which every block a chunk places has to lie in. */
  private readonly payloadStart: number;
  private readonly payloadEnd: number;
  /** For each chunk read, where each of its blocks starts, then where the
   * last ends. */
  readonly held = new Map<number, number[]>();

  constructor(index: Uint8Array, section: Section, payload: Section) {
    if (index.length < 16) throw new MokujiError("payload offset chunk index is too short");
    const view = new DataView(index.buffer, index.byteOffset, index.length);
    // Every document's block is found by dividing by it, as with resident
    // offsets (SPEC.md §5.5.1a).
    if (view.getUint32(4, true) === 0) throw new MokujiError("payload blocks hold no documents");
    this.blockCount = view.getUint32(8, true);
    this.perChunk = view.getUint32(12, true);
    if (this.perChunk === 0) throw new MokujiError("payload offset chunks hold no blocks");
    this.count = Math.ceil(this.blockCount / this.perChunk);
    // Its length checked at open, and each chunk's two offsets when it is
    // looked up, as the other readers check them: a chunk index's order is
    // the chunks' to answer for, not the open's (TOWARD-1.0.md).
    if (index.length !== 16 + 8 * (this.count + 1)) {
      throw new MokujiError("the payload offset chunk index is not as long as its count makes it");
    }
    // The chunks fill their section, so a chunk the index places is in it.
    const at = (i: number) => Number(view.getBigUint64(16 + 8 * i, true));
    if (at(0) !== section.offset || at(this.count) !== section.offset + section.length) {
      throw new MokujiError("payload offset chunks do not fill their section");
    }
    this.codec = section.codec;
    this.payloadStart = payload.offset;
    this.payloadEnd = payload.offset + payload.length;
  }

  /** Chunk `c`, decompressed, as where each of its blocks starts and then
   * where the last ends, each checked to lie in the payload section (SPEC.md
   * §8). */
  decode(c: number, bytes: Uint8Array): number[] {
    if (bytes.length < 8) throw new MokujiError("payload offset chunk is too short");
    let cursor = Number(new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true));
    if (cursor < this.payloadStart) throw new MokujiError("payload block lies outside the payload section");
    const blocks = Math.min(this.perChunk, this.blockCount - c * this.perChunk);
    // Grown as lengths arrive rather than sized by the count: each takes a
    // byte at least, so a chunk too short for its count runs out first.
    const starts = [cursor];
    const lengths = new Cursor(bytes, 8);
    for (let i = 0; i < blocks; i++) {
      if (lengths.pos >= bytes.length) throw new MokujiError("payload offset chunk holds too few lengths");
      const length = lengths.varint();
      if (length === 0) throw new MokujiError("payload block is empty");
      cursor += length;
      if (cursor > this.payloadEnd) throw new MokujiError("payload block lies outside the payload section");
      starts.push(cursor);
    }
    if (lengths.pos !== bytes.length) throw new MokujiError("trailing bytes in a payload offset chunk");
    // The first chunk begins the payload and the last ends it; the rest are
    // checked against their neighbours as they are held.
    if ((c === 0 && starts[0] !== this.payloadStart) || (c === this.count - 1 && cursor !== this.payloadEnd)) {
      throw new MokujiError("payload offset chunks are not contiguous");
    }
    return starts;
  }
}

class Cursor {
  constructor(
    public bytes: Uint8Array,
    public pos = 0,
  ) {}

  // At most ten bytes, and nothing past 64 bits, as the other readers decode
  // it (SPEC.md §5.3.1): a longer encoding is refused rather than read as the
  // value it happens to carry. A value past 2^53 comes back rounded, as a
  // number does; every such value is a count or an offset no file this reader
  // can open reaches, so it fails the check made on it.
  varint(): number {
    let value = 0;
    let shift = 1;
    for (let i = 0; i < 10; i++) {
      const byte = this.bytes[this.pos++];
      if (byte === undefined) throw new MokujiError("truncated varint");
      // The tenth byte holds bit 63 and nothing above it.
      if (i === 9 && (byte & 0x7f) > 1) throw new MokujiError("varint overflows 64 bits");
      value += (byte & 0x7f) * shift;
      if ((byte & 0x80) === 0) return value;
      shift *= 128;
    }
    throw new MokujiError("varint is longer than ten bytes");
  }

  /** A varint as `varint` reads it, exactly, past 2^53 too. */
  varintBig(): bigint {
    let value = 0n;
    for (let i = 0; i < 10; i++) {
      const byte = this.bytes[this.pos++];
      if (byte === undefined) throw new MokujiError("truncated varint");
      if (i === 9 && (byte & 0x7f) > 1) throw new MokujiError("varint overflows 64 bits");
      value |= BigInt(byte & 0x7f) << BigInt(7 * i);
      if ((byte & 0x80) === 0) return value;
    }
    throw new MokujiError("varint is longer than ten bytes");
  }

  /** `n` bytes from here, refused if there are fewer. */
  take(n: number, what: string): Uint8Array {
    if (n > this.bytes.length - this.pos) throw new MokujiError(`truncated ${what}`);
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  // A front-coded key, decoded against the previous one (SPEC.md §5.3.1).
  key(previous: Uint8Array): Uint8Array {
    const shared = this.varint();
    const length = this.varint();
    if (shared > previous.length) throw new MokujiError("shared prefix too long");
    // Checked before the length sizes anything, and so that a key cut short
    // is refused rather than read with zeros where its bytes would be.
    if (length > this.bytes.length - this.pos) throw new MokujiError("truncated key");
    const out = new Uint8Array(shared + length);
    out.set(previous.subarray(0, shared));
    out.set(this.bytes.subarray(this.pos, this.pos + length), shared);
    this.pos += length;
    return out;
  }

  // One bit-packed group, least significant bit first (SPEC.md §5.4.1). Its
  // length and a width of at most 64 are checked, which decoding needs; a
  // width wider than the values need and padding bits that are set are the
  // writer's rules, which a verifier checks and every reader reads past.
  group(count: number): number[] {
    if (this.pos >= this.bytes.length) throw new MokujiError("truncated bit-packed group");
    const width = this.bytes[this.pos++]!;
    if (width > 64) throw new MokujiError(`bit width ${width} is over 64`);
    const packed = this.take(Math.ceil((count * width) / 8), "bit-packed group");
    const out = new Array<number>(count);
    for (let i = 0; i < count; i++) {
      let value = 0;
      let scale = 1;
      for (let bit = 0; bit < width; bit++) {
        const at = i * width + bit;
        if (packed[at >> 3]! & (1 << (at & 7))) {
          // A number holds integers exactly only below 2^53, so a value with
          // a bit set past that is refused rather than read as another one.
          // A wide group of small values is read, as the other readers read it.
          if (bit >= 53) throw new MokujiError("a bit-packed value exceeds what this reader can hold exactly");
          value += scale;
        }
        scale *= 2;
      }
      out[i] = value;
    }
    return out;
  }

  values(count: number): number[] {
    const out: number[] = [];
    while (out.length < count) {
      out.push(...this.group(Math.min(128, count - out.length)));
    }
    return out;
  }
}

function compare(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!;
  }
  return a.length - b.length;
}

function startsWith(key: Uint8Array, prefix: Uint8Array): boolean {
  if (key.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (key[i] !== prefix[i]) return false;
  }
  return true;
}

/** The most a compressed unit may declare (SPEC.md §5.6). */
const UNIT_MAX = 2 ** 30;

/**
 * A raw deflate stream, decompressed to exactly `length` bytes. Read chunk by
 * chunk, so that decompressing stops once the output passes `length`, rather
 * than after all of it is made; and held as it arrives, so that what is
 * allocated is what the stream makes, not what a unit of a few bytes declares.
 * Every failure is a MokujiError: a stream that is not deflate, or one with
 * bytes after its end, is a malformed file (SPEC.md §5.6), however the
 * runtime raises it.
 */
async function decompress(stream: Uint8Array, length: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let filled = 0;
  try {
    // A view of a plain ArrayBuffer: what DecompressionStream is given is never
    // a SharedArrayBuffer, since every unit comes from a fetch or a slice of one.
    const reader = new Blob([stream as Uint8Array<ArrayBuffer>])
      .stream()
      .pipeThrough(new DecompressionStream("deflate-raw"))
      .getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // Checked a chunk at a time, as the runtime hands them over: a runtime
      // may make a chunk's worth past the declared length before this sees
      // it, which bounds what a unit costs by its input, not by a byte.
      if (value.length > length - filled) {
        await reader.cancel().catch(() => {});
        throw new MokujiError("unit does not match its declared length");
      }
      chunks.push(value);
      filled += value.length;
    }
  } catch (error) {
    if (error instanceof MokujiError) throw error;
    throw new MokujiError(`a compressed unit does not decompress: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (filled !== length) throw new MokujiError("unit does not match its declared length");
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/**
 * How this runtime's DecompressionStream treats the end of a deflate stream,
 * asked once of the empty stream (`03 00`): `strict` if it refuses a byte
 * after it, as current browsers and Node do; `cut` if it reads past one but
 * refuses the stream cut short, so a unit can be checked by trying it without
 * its last byte; `unusable` if it accepts both, when neither tells a unit
 * with a byte after its stream from one without.
 */
let streamEnds: Promise<"strict" | "cut" | "unusable"> | undefined;
const fails = (p: Promise<unknown>): Promise<boolean> => p.then(() => false, () => true);
const runtimeStreamEnds = (): Promise<"strict" | "cut" | "unusable"> =>
  (streamEnds ??= (async () => {
    // The cut-short probe first: a runtime that accepts a stream cut short
    // is unusable however it treats a byte after one.
    const refusesCut = await fails(decompress(Uint8Array.of(0x03), 0));
    if (!refusesCut) return "unusable";
    return (await fails(decompress(Uint8Array.of(0x03, 0x00, 0x00), 0))) ? "strict" : "cut";
  })());

async function inflate(unit: Uint8Array): Promise<Uint8Array> {
  const cursor = new Cursor(unit);
  const length = cursor.varint();
  // Refused before any of it is decompressed, so that a few bytes cannot ask
  // for gigabytes (SPEC.md §5.6, §8).
  if (length > UNIT_MAX) throw new MokujiError("a compressed unit declares more than 2^30 bytes");
  const stream = unit.subarray(cursor.pos);
  const out = await decompress(stream, length);
  // A deflate stream ends in its last byte, which always holds a bit of the
  // final block, so a stream without its last byte cannot end. Where the
  // runtime would read past bytes after the stream, one that still makes the
  // whole output without its last byte had a byte after its end.
  const ends = await runtimeStreamEnds();
  if (ends === "unusable") {
    throw new MokujiError("this runtime's DecompressionStream accepts a deflate stream cut short, so a compressed unit cannot be checked");
  }
  if (ends === "cut") {
    const ended = await decompress(stream.subarray(0, stream.length - 1), length).then(
      () => true,
      () => false,
    );
    if (ended) throw new MokujiError("a compressed unit has bytes after its deflate stream");
  }
  return out;
}

/** The payload offsets' fields before the offsets themselves (SPEC.md §5.5.1). */
const PAYLOAD_HEADER_LEN = 12;

/**
 * An offset section, checked once when the file is opened (SPEC.md §5.3.3,
 * §5.5.1): exactly `blocks + 1` offsets after `base` bytes, strictly
 * increasing, and the blocks they bound inside `section`. Two equal would be
 * an empty block, and every reader refuses them alike, whether or not a query
 * would reach it.
 */
function checkOffsets(table: Uint8Array, base: number, blocks: number, section: Section, what: string): void {
  if (table.length - base !== (blocks + 1) * 8) {
    throw new MokujiError(`the ${what} offsets are not as long as their count makes them`);
  }
  const view = new DataView(table.buffer, table.byteOffset, table.length);
  // Compared as the integers they are, which past 2^53 a number is not.
  let previous = view.getBigUint64(base, true);
  if (previous < BigInt(section.offset)) throw new MokujiError(`a ${what} block lies outside its section`);
  for (let i = 1; i <= blocks; i++) {
    const offset = view.getBigUint64(base + i * 8, true);
    if (offset <= previous) throw new MokujiError(`the ${what} offsets are not strictly increasing`);
    previous = offset;
  }
  if (previous > BigInt(section.offset + section.length)) {
    throw new MokujiError(`a ${what} block lies outside its section`);
  }
}

/** Bytes as a string, one character per byte, to key a Map by. */
const byteKey = (bytes: Uint8Array): string => String.fromCharCode(...bytes);

/** The completions section (SPEC.md §5.3.5), checked as a reader must. */
function decodeCompletions(bytes: Uint8Array, numDocs: number): Completions {
  const cursor = new Cursor(bytes);
  const minTerms = cursor.varint();
  const maxSpan = cursor.varint();
  const docsPerEntry = cursor.varint();
  const count = cursor.varint();
  if (docsPerEntry === 0) throw new MokujiError("a completion entry lists no documents");
  const entries = new Map<string, number[]>();
  let previous: Uint8Array = new Uint8Array(0);
  for (let i = 0; i < count; i++) {
    const key = cursor.key(previous);
    if (key.length === 0 || (i > 0 && compare(key, previous) <= 0)) {
      throw new MokujiError("completion prefixes are empty or out of order");
    }
    previous = key;
    const n = cursor.varint();
    if (n === 0 || n > docsPerEntry) throw new MokujiError("a completion lists too few or too many");
    const docs: number[] = [];
    const seen = new Set<number>();
    let last = 0;
    for (let j = 0; j < n; j++) {
      last += unzigzag(cursor.varint());
      if (last < 0 || last >= numDocs || seen.has(last)) {
        throw new MokujiError("a completion lists a document outside the index, or twice");
      }
      seen.add(last);
      docs.push(last);
    }
    entries.set(byteKey(key), docs);
  }
  if (cursor.pos !== bytes.length) throw new MokujiError("trailing bytes in the completions section");
  return { minTerms, maxSpan, docsPerEntry, entries };
}

/** Named columns of per-document numbers (SPEC.md §5.8). */
function decodeColumns(bytes: Uint8Array, numDocs: number): Map<string, Column> {
  const cursor = new Cursor(bytes);
  const count = cursor.varint();
  const headers: [string, number][] = [];
  for (let i = 0; i < count; i++) {
    const length = cursor.varint();
    // A name is UTF-8 (SPEC.md §5.8): one decoded lossily could be the name
    // of another column as well, so it is refused.
    let name: string;
    try {
      name = strictUtf8.decode(cursor.take(length, "attribute column name"));
    } catch (error) {
      if (error instanceof MokujiError) throw error;
      throw new MokujiError("an attribute column's name is not UTF-8");
    }
    const raw = cursor.take(1, "attribute column header")[0]!;
    if (headers.some(([taken]) => taken === name)) {
      throw new MokujiError("two attribute columns share a name");
    }
    headers.push([name, raw > 127 ? raw - 256 : raw]);
  }
  const columns = new Map<string, Column>();
  for (const [name, scaleExponent] of headers) {
    columns.set(name, { name, scaleExponent, values: cursor.values(numDocs).map(unzigzag) });
  }
  if (cursor.pos !== bytes.length) {
    throw new MokujiError("trailing bytes in the document attributes section");
  }
  return columns;
}

const text = (value: CborValue | undefined): string | null =>
  typeof value === "string" ? value : null;

const isMap = (value: CborValue | undefined): value is { [key: string]: CborValue } =>
  value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Uint8Array);

const field = (value: CborValue | undefined, key: string): CborValue | undefined =>
  isMap(value) ? value[key] : undefined;

/**
 * The file a metadata source entry binds this one to (SPEC.md §6.1), null
 * when it states none, or a reason when it states one wrongly: an entry that
 * is not a map, as every entry is (SPEC.md §6), a digest that is not text in
 * `<algorithm>:<lowercase hex>` form, or one without a length.
 * `boundTo` refuses such an entry when it is asked about a pair, as Rust's
 * `Index::bound_to` does; Rust's `MokujiIndex`, which decodes the metadata
 * into types when it opens a file, refuses the file then.
 */
function boundOf(entry: CborValue | undefined): { digest: string; length: number } | string | null {
  if (!isMap(entry)) return "a metadata source is not a map";
  const digest = field(entry, "digest");
  if (digest === undefined) return null;
  if (typeof digest !== "string") return "a metadata source's digest is not text";
  if (!/^[^:]+:[0-9a-f]+$/.test(digest)) return "a metadata source's digest is not <algorithm>:<lowercase hex>";
  const length = field(entry, "length");
  // Past 2^53 the decoder gives an integer it cannot hold exactly. No file this
  // reader can open is that long, so such a length never matches, but it is a
  // length all the same, as it is to the other readers.
  if (typeof length !== "number" || !Number.isInteger(length) || length < 0) {
    return "a metadata source with a digest has no length";
  }
  return { digest, length };
}

// --- a file ---------------------------------------------------------------

/** One open Mokuji file: its resident set held, everything else read on demand. */
export class MokujiIndex {
  /** Everything a query costs, so the page can show it rather than claim it. */
  stats: Stats = { requests: 0, bytes: 0 };
  /** Whether neighbouring blocks are read in one request (SPEC.md §4 allows
   * it: the count can only fall). On by default; the conformance suite turns
   * it off to check the count the cases state, block by block. */
  coalesce = true;
  /** Called with every range request, so a page can show the requests
   * themselves rather than a count of them. */
  onRequest: ((request: RequestInfo) => void) | null = null;
  /** The file's length, once the source has said it: a `Blob` and a source
   * with a `size` do from the start, a URL in its first answer, by a
   * Content-Range total or a whole body; undefined where it never does. */
  fileLength: number | undefined;
  /** What fetches a URL; the global `fetch` unless `open` was given one. */
  private readonly fetchUrl: typeof fetch | undefined;
  /** The whole term blocks section and where it starts, when it is held
   * rather than fetched (`residentDictionary`). */
  private heldTermBlocks: { offset: number; bytes: Uint8Array } | null = null;

  flags!: number;
  numDocs!: number;
  sumDoclen!: number;
  sections!: Map<number, Section>;
  /** The metadata section, decoded (SPEC.md §6). */
  meta!: CborValue;
  /** Which state of the index this is: a new index is a new generation. */
  generation!: number;
  /** The profile the file follows, or null when it names none. */
  profile!: Profile | null;
  /** The application-defined additions (`attrs`), or null when there are none. */
  attrs!: { [key: string]: CborValue } | null;
  tokenizerId!: string;
  /** The tokenizer's parameters, empty when the file records none. */
  tokenizerParams!: { [key: string]: CborValue };
  /** The index's license, as an SPDX expression, if it states one. */
  license!: string | null;
  /** The credit its results carry, if it states one. */
  attribution!: string | null;
  /** What it was derived from, and when (SPEC.md §6). */
  sources!: Provenance[];
  /**
   * The file's digest (SPEC.md §5.9), `sha2-256:<lowercase hex>`, or null for
   * a file written before files had one, or with an algorithm this reader
   * does not know.
   */
  digest!: string | null;
  /** What wrote it, and how. */
  generator!: Generator;
  /** What a query goes through before it is looked up. */
  normalize!: Normalize;
  docLengths!: number[] | null;
  columns!: Map<string, Column>;
  completions!: Completions | null;
  termIndex!: Uint8Array;
  termBlockOffsets!: Uint8Array;
  /** The payload offsets section, or in a file that holds them in chunks, the
   * chunk index (SPEC.md §5.5.1a); the two begin alike. */
  payloadOffsets: Uint8Array | undefined;
  /** The chunks of payload offsets, in a file that holds them so; null where
   * they are resident. */
  private offsetChunks: OffsetChunks | null = null;
  blockCount!: number;
  boundaries!: Uint8Array[];

  /** A URL, or what the bytes are read from; a `Blob` is read as a `Source`. */
  readonly source: string | Source;

  /**
   * @param source a URL, a `Blob`, or a `Source` returning bytes — which is
   * what lets the same reader be tested against a file on disk.
   */
  constructor(source: string | Source | Blob, options: OpenOptions = {}) {
    this.fetchUrl = options.fetch;
    if (isBlob(source)) {
      // A slice of a file-backed Blob reads that range and no more, so a
      // file of gigabytes costs what a query touches, as over HTTP.
      this.source = {
        read: async (offset, length) =>
          new Uint8Array(await source.slice(offset, offset + length).arrayBuffer()),
      };
      this.fileLength = source.size;
    } else {
      this.source = source;
      // As the other languages take a source's size (Go's Sizer, Python's
      // `size`): only a whole, non-negative number of bytes is a length.
      if (typeof source !== "string" && Number.isSafeInteger(source.size) && source.size! >= 0) {
        this.fileLength = source.size;
      }
    }
  }

  resetStats(): void {
    this.stats = { requests: 0, bytes: 0 };
  }

  /**
   * `length` bytes at `offset`. A range that runs past the end of the file is
   * refused (SPEC.md §8) rather than answered with what there is, unless
   * `upTo` says fewer is fine — as it is for the opening read, which asks for
   * more than a small file holds.
   */
  async read(offset: number, length: number, upTo = false): Promise<Uint8Array> {
    if (length === 0) return new Uint8Array(0);
    if (!upTo && this.fileLength !== undefined && offset + length > this.fileLength) {
      throw new MokujiError(`${length} bytes at ${offset} lie past the end of the file`);
    }
    const bytes = await this.fetchRange(offset, length);
    if (!upTo && bytes.length !== length) {
      throw new MokujiError(`${length} bytes at ${offset} lie past the end of the file`);
    }
    return bytes;
  }

  private async fetchRange(offset: number, length: number): Promise<Uint8Array> {
    if (typeof this.source !== "string") {
      const bytes = await this.source.read(offset, length);
      this.stats.requests += 1;
      this.stats.bytes += bytes.length;
      if (this.onRequest) this.onRequest({ offset, length: bytes.length });
      return bytes;
    }

    const fetchUrl = this.fetchUrl ?? globalThis.fetch;
    const response = await fetchUrl(this.source, {
      headers: { Range: `bytes=${offset}-${offset + length - 1}` },
    });
    const ignored = () =>
      new MokujiError(
        `the server ignored the Range header (status ${response.status}); ` +
          `Mokuji needs range requests to be honoured`,
      );
    let bytes: Uint8Array;
    if (response.status === 200 && offset === 0) {
      // Some servers answer a range that reaches past the end of a small
      // file with the whole of it. The whole body is the file, and says its
      // length; a body longer than was asked is a server that ignored the
      // range, and is refused as one, before it is read where it says so.
      const declared = response.headers.get("Content-Length");
      if (declared !== null && Number(declared) > length) throw ignored();
      bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > length) throw ignored();
      this.fileLength ??= bytes.length;
    } else {
      if (response.status !== 206) throw ignored();
      // `bytes first-last/total`. A range that starts anywhere but where it
      // was asked to is other bytes, however many there are of them (SPEC.md
      // §8). `bytes 0-99/*` says the length is not known, and is left so;
      // only a total of digits is a length, as the other languages read it.
      // Read alike in every language: spaces and tabs around it, one space
      // after the unit, ASCII digits.
      const range = /^[ \t]*bytes ([0-9]+)-([0-9]+)\/([0-9]+|\*)[ \t]*$/.exec(response.headers.get("Content-Range") ?? "");
      if (!range || Number(range[1]) !== offset) {
        throw new MokujiError(
          `the server answered bytes ${offset}-${offset + length - 1} with ` +
            `${response.headers.get("Content-Range") ?? "no Content-Range"}`,
        );
      }
      if (range[3] !== "*" && this.fileLength === undefined) this.fileLength = Number(range[3]);
      bytes = new Uint8Array(await response.arrayBuffer());
    }
    this.stats.requests += 1;
    this.stats.bytes += bytes.length;
    if (this.onRequest) this.onRequest({ offset, length: bytes.length });
    return bytes;
  }

  async unit(bytes: Uint8Array, codec: number): Promise<Uint8Array> {
    if (codec === CODEC_RAW) return bytes;
    if (codec === CODEC_DEFLATE) return inflate(bytes);
    throw new MokujiError(`codec ${codec} is registered but not implemented here`);
  }

  private section(id: number): Section {
    const section = this.sections.get(id);
    if (!section) throw new MokujiError(`section ${id} is missing`);
    return section;
  }

  static async open(source: string | Source | Blob, options: OpenOptions = {}): Promise<MokujiIndex> {
    const index = new MokujiIndex(source, options);
    // One request for the resident set, optimistically. SPEC.md §5 recommends
    // a layout that puts all of it at the head of the file for exactly this.
    const expected = options.expectedLength;
    const hint = Number.isSafeInteger(expected) && expected! >= HEADER_LEN ? expected : undefined;
    const asked = openPrefixLength(index.fileLength ?? hint);
    const prefix = await index.read(0, asked, true);
    // A source may learn the length from its first answer, as a URL does,
    // and say it then, as Go's Sizer and Python's `size` may.
    const size = typeof index.source === "string" ? undefined : index.source.size;
    if (index.fileLength === undefined && Number.isSafeInteger(size) && size! >= 0) index.fileLength = size;
    // Fewer bytes than asked for is the whole file only where the source
    // says how long the file is, as a size, a Content-Range total or a whole
    // body does, and says this. Otherwise a short read is indistinguishable
    // from a source that stopped early, and a file cut short would open as
    // whole, as the Rust reader refuses to (SPEC.md §8).
    if (prefix.length < asked && index.fileLength !== prefix.length) {
      throw new MokujiError(
        index.fileLength === undefined
          ? `the source answered ${prefix.length} of the ${asked} bytes asked when opening, and cannot say how long the file is`
          : `the source answered ${prefix.length} of the ${asked} bytes asked when opening, of a file of ${index.fileLength}`,
      );
    }
    if (prefix.length < HEADER_LEN) throw new MokujiError("not a Mokuji file");

    const view = new DataView(prefix.buffer, prefix.byteOffset);
    const magic = utf8.decode(prefix.subarray(0, 8));
    if (magic !== MAGIC && magic !== MAGIC_V0) throw new MokujiError("not a Mokuji file");
    if (prefix[8] !== 0) throw new MokujiError(`unsupported major version ${prefix[8]}`);

    index.flags = view.getUint16(10, true);
    if (index.flags & FLAG_HAS_POSITIONS && !(index.flags & FLAG_HAS_FREQS)) {
      throw new MokujiError("positions are flagged without frequencies");
    }
    index.numDocs = Number(view.getBigUint64(16, true));
    index.sumDoclen = Number(view.getBigUint64(24, true));

    const tableOffset = Number(view.getBigUint64(32, true));
    const tableLength = view.getUint32(40, true);
    const count = view.getUint32(12, true);
    // Checked before the count sizes anything (SPEC.md §8). A table longer
    // than its entries is read, and the bytes after them ignored (SPEC.md
    // §5.2); they are still checked to lie in the file, as every length is.
    if (tableLength < count * SECTION_ENTRY_LEN) {
      throw new MokujiError("the section table is shorter than its entries");
    }
    if (index.fileLength !== undefined && tableOffset + tableLength > index.fileLength) {
      throw new MokujiError("the section table lies past the end of the file");
    }
    // The whole stated length is read, as the other readers read it, so that
    // a table whose spare bytes run past the end of the file is refused even
    // where the file's length is not known.
    const table =
      tableOffset + tableLength <= prefix.length
        ? prefix.subarray(tableOffset, tableOffset + tableLength)
        : await index.read(tableOffset, tableLength);

    index.sections = new Map();
    const tableView = new DataView(table.buffer, table.byteOffset);
    let previousId = -1;
    for (let i = 0; i < count; i++) {
      const at = i * SECTION_ENTRY_LEN;
      const id = tableView.getUint16(at, true);
      // As the other readers check every entry at open, so that a file one
      // of them refuses is refused here too, and not only when the section
      // that lies outside it is read.
      if (id <= previousId) throw new MokujiError("the section table is out of order");
      previousId = id;
      const offset = Number(tableView.getBigUint64(at + 8, true));
      const length = Number(tableView.getBigUint64(at + 16, true));
      if (index.fileLength !== undefined && offset + length > index.fileLength) {
        throw new MokujiError(`section 0x${id.toString(16).padStart(4, "0")} lies past the end of the file`);
      }
      index.sections.set(id, { codec: table[at + 2]!, offset, length });
    }

    const wanted: number[] = [SECTION.META, SECTION.TERM_INDEX, SECTION.TERM_BLOCK_OFFSETS];
    // Payload offsets are resident, or in chunks with only their index
    // resident; never both, and never an index without its chunks (SPEC.md
    // §5.5.1a).
    const chunked = index.sections.has(SECTION.PAYLOAD_OFFSET_INDEX);
    if (index.flags & FLAG_HAS_PAYLOAD) {
      if (chunked && index.sections.has(SECTION.PAYLOAD_OFFSETS)) {
        throw new MokujiError("payload offsets are both resident and in chunks");
      }
      if (chunked && !index.sections.has(SECTION.PAYLOAD_OFFSET_CHUNKS)) {
        throw new MokujiError("payload offset chunk index without the chunks");
      }
      wanted.push(chunked ? SECTION.PAYLOAD_OFFSET_INDEX : SECTION.PAYLOAD_OFFSETS);
    }
    // Both are read in bulk before any payload is, which is what makes them
    // worth having as sections of their own (SPEC.md §5.7, §5.8). A reader that
    // fetched them per query would pay for the separation twice.
    // Completions too: whether a prefix has an entry decides what it costs,
    // and has to be known before anything is read for it (SPEC.md §4.1.1).
    for (const id of [SECTION.COMPLETIONS, SECTION.DOC_LENGTHS, SECTION.DOC_ATTRIBUTES]) {
      if (index.sections.has(id)) wanted.push(id);
    }
    // Resident when present, so that a pair of files can be checked without
    // reading anything more (SPEC.md §6.1).
    const digest = index.sections.get(SECTION.DIGEST);
    if (digest) {
      if (digest.codec !== CODEC_RAW || digest.length === 0) {
        throw new MokujiError("the digest section is empty or not stored raw");
      }
      wanted.push(SECTION.DIGEST);
    }
    for (const id of wanted) index.section(id);
    // Required though not read here, so that a file without one is refused when
    // it is opened, as every reader refuses it, and not at the first query that
    // reaches for it (SPEC.md §5.2).
    index.section(SECTION.TERM_BLOCKS);
    const postings = index.section(SECTION.POSTINGS);
    // Checked whether or not HAS_POSITIONS is set, as every reader checks it:
    // a positions section in the table is held to being raw (SPEC.md §5.2).
    const positions =
      index.flags & FLAG_HAS_POSITIONS ? index.section(SECTION.POSITIONS) : index.sections.get(SECTION.POSITIONS);
    if (index.flags & FLAG_HAS_PAYLOAD) index.section(SECTION.PAYLOAD);
    // A run of either is addressed on its own, and read as it is stored
    // (SPEC.md §5.6), so the table saying otherwise is a malformed file.
    if (postings.codec !== CODEC_RAW) throw new MokujiError("the postings section is not stored raw");
    if (positions && positions.codec !== CODEC_RAW) throw new MokujiError("the positions section is not stored raw");

    // The recommended layout puts everything resident at the head of the file,
    // so when the opening prefix does not reach far enough the remedy is one
    // wider read rather than one read per section.
    const spanEnd = Math.max(
      ...wanted.map((id) => {
        const s = index.section(id);
        return s.offset + s.length;
      }),
    );
    let span = prefix;
    if (spanEnd > prefix.length) {
      // Only the part not already in hand. Re-reading the prefix would double
      // the bytes for no reason, and the opening cost is on screen.
      const tail = await index.read(prefix.length, spanEnd - prefix.length);
      span = new Uint8Array(prefix.length + tail.length);
      span.set(prefix);
      span.set(tail, prefix.length);
    }

    const resident = async (id: number): Promise<Uint8Array> => {
      const section = index.section(id);
      return index.unit(span.subarray(section.offset, section.offset + section.length), section.codec);
    };

    // One item and nothing after it, as the Rust reader requires: bytes past
    // the item are a section that says more than it can be read as.
    index.meta = decodeCbor(await resident(SECTION.META));
    // Required (SPEC.md §6), as the Rust reader requires it: read as
    // `identity`, a file of normalized terms would be searched as typed and
    // miss them without saying why. An empty id names none, and is refused
    // as a missing one is.
    const tokenizerId = text(field(field(index.meta, "tokenizer"), "id"));
    if (!tokenizerId) throw new MokujiError("metadata tokenizer has no id");
    index.tokenizerId = tokenizerId;
    const generation = field(index.meta, "generation");
    index.generation = Number.isSafeInteger(generation) && (generation as number) >= 0 ? (generation as number) : 0;
    // SPEC.md §6 makes its shape the format's, so a profile without an id or a
    // params map is a malformed file; only which profiles there are is the
    // registry's, and one this reader does not know is read past.
    const profile = field(index.meta, "profile");
    if (profile === undefined) {
      index.profile = null;
    } else {
      const id = text(field(profile, "id"));
      if (id === null) throw new MokujiError("metadata profile has no id");
      const profileParams = field(profile, "params");
      if (!isMap(profileParams)) throw new MokujiError("metadata profile has no params map");
      index.profile = { id, params: { ...profileParams } };
    }
    const attrs = field(index.meta, "attrs");
    index.attrs = isMap(attrs) ? { ...attrs } : null;
    const tokenizerParams = field(field(index.meta, "tokenizer"), "params");
    index.tokenizerParams = isMap(tokenizerParams) ? { ...tokenizerParams } : {};
    // The index's license and the credit its results carry (SPEC.md §6). A
    // page that shows results owes the credit, so it is kept at hand.
    index.license = text(field(index.meta, "license"));
    index.attribution = text(field(index.meta, "attribution"));
    const generator = field(index.meta, "generator");
    const params = field(generator, "params");
    index.generator = {
      name: text(field(generator, "name")),
      version: text(field(generator, "version")),
      params:
        params !== null && typeof params === "object" && !Array.isArray(params) && !(params instanceof Uint8Array)
          ? { ...params }
          : {},
    };
    const sources = field(index.meta, "source");
    index.sources = (Array.isArray(sources) ? sources : []).map((entry) => ({
      contentHash: text(field(entry, "content_hash")) ?? "",
      uri: text(field(entry, "uri")),
      retrieved: text(field(entry, "retrieved")),
      modified: text(field(entry, "modified")),
      bound: ((b) => (typeof b === "string" ? null : b))(boundOf(entry)),
    }));
    // A digest by an algorithm this reader does not know is no digest to it,
    // and does not make the file unreadable (SPEC.md §5.9).
    index.digest = null;
    if (digest) {
      const bytes = span.subarray(digest.offset, digest.offset + digest.length);
      if (bytes[0] === DIGEST_SHA2_256) {
        if (bytes.length !== DIGEST_LEN) throw new MokujiError("a SHA-256 digest section is not 33 bytes");
        index.digest = `sha2-256:${Array.from(bytes.subarray(1), (b) => b.toString(16).padStart(2, "0")).join("")}`;
      }
    }
    const normalize = TOKENIZERS[index.tokenizerId];
    if (normalize) {
      index.normalize = normalize;
    } else {
      // Readable, just not reachable by an unnormalized query. Saying so beats
      // returning nothing and looking broken.
      console.warn(`unknown tokenizer '${index.tokenizerId}'; queries used as typed`);
      index.normalize = (q) => q;
    }

    index.docLengths = null;
    if (index.sections.has(SECTION.DOC_LENGTHS)) {
      const cursor = new Cursor(await resident(SECTION.DOC_LENGTHS));
      index.docLengths = cursor.values(index.numDocs);
      // The values fill the section exactly (SPEC.md §5.7).
      if (cursor.pos !== cursor.bytes.length) throw new MokujiError("trailing bytes in the document lengths section");
    }
    index.columns = index.sections.has(SECTION.DOC_ATTRIBUTES)
      ? decodeColumns(await resident(SECTION.DOC_ATTRIBUTES), index.numDocs)
      : new Map();

    index.completions = index.sections.has(SECTION.COMPLETIONS)
      ? decodeCompletions(await resident(SECTION.COMPLETIONS), index.numDocs)
      : null;

    index.termIndex = await resident(SECTION.TERM_INDEX);
    index.termBlockOffsets = await resident(SECTION.TERM_BLOCK_OFFSETS);
    if (index.flags & FLAG_HAS_PAYLOAD) {
      index.payloadOffsets = await resident(chunked ? SECTION.PAYLOAD_OFFSET_INDEX : SECTION.PAYLOAD_OFFSETS);
      if (chunked) {
        index.offsetChunks = new OffsetChunks(
          index.payloadOffsets,
          index.section(SECTION.PAYLOAD_OFFSET_CHUNKS),
          index.section(SECTION.PAYLOAD),
        );
      }
    }

    // Boundary keys, decoded once. They are what lets a prefix scan know
    // whether the next block can extend the range without fetching it.
    const cursor = new Cursor(index.termIndex, 4);
    // Bounded by the section, so that a term index too short for its count is
    // refused rather than read on into whatever follows it in the buffer.
    if (index.termIndex.length < 4) throw new MokujiError("the term index is too short");
    index.blockCount = new DataView(index.termIndex.buffer, index.termIndex.byteOffset, 4).getUint32(0, true);
    index.boundaries = [];
    let previous: Uint8Array = new Uint8Array(0);
    for (let i = 0; i < index.blockCount; i++) {
      const key = cursor.key(previous);
      // The block search would silently pick the wrong block (SPEC.md §5.3.2).
      if (i > 0 && compare(previous, key) >= 0) {
        throw new MokujiError("the term index is not strictly increasing");
      }
      previous = key;
      index.boundaries.push(previous);
    }
    checkOffsets(index.termBlockOffsets, 0, index.blockCount, index.section(SECTION.TERM_BLOCKS), "term block");
    if (index.payloadOffsets && !chunked) {
      const header = index.payloadOffsets;
      if (header.length < PAYLOAD_HEADER_LEN) throw new MokujiError("the payload offsets section is too short");
      const view = new DataView(header.buffer, header.byteOffset, header.length);
      // Every document's block is found by dividing by it (SPEC.md §5.5.1).
      if (view.getUint32(4, true) === 0) throw new MokujiError("payload blocks hold no documents");
      const blocks = view.getUint32(8, true);
      checkOffsets(header, PAYLOAD_HEADER_LEN, blocks, index.section(SECTION.PAYLOAD), "payload");
    }

    if (options.residentDictionary) {
      // One read, of the section as stored: each block is still decompressed
      // on its own when it is looked in, so what is held is the compressed
      // size.
      const section = index.section(SECTION.TERM_BLOCKS);
      // As the Rust reader bounds it: one read, of a length a range read can ask for.
      if (section.length > 0xffffffff) throw new MokujiError("the term dictionary is too large to hold");
      // Taken from what opening read where it lies there, as it does in a
      // file whose dictionary is small, as the other readers take it.
      const end = section.offset + section.length;
      const bytes = end <= span.length ? span.slice(section.offset, end) : await index.read(section.offset, section.length);
      index.heldTermBlocks = { offset: section.offset, bytes };
    }
    if (options.residentPayloadOffsets && index.offsetChunks && index.offsetChunks.count > 0) {
      const chunks = index.offsetChunks;
      const section = index.section(SECTION.PAYLOAD_OFFSET_CHUNKS);
      if (section.length > 0xffffffff) throw new MokujiError("the payload offset chunks are too large to hold");
      const bytes = await index.read(section.offset, section.length);
      // Each chunk begins where the one before it ends, the first where the
      // payload does (SPEC.md §5.5.1a); `decode` checks the ends.
      let end: number | undefined;
      for (let c = 0; c < chunks.count; c++) {
        const [start, length] = index.offsetPair(index.payloadOffsets!, 16, c, SECTION.PAYLOAD_OFFSET_CHUNKS);
        const unit = bytes.subarray(start - section.offset, start - section.offset + length);
        const starts = chunks.decode(c, await index.unit(unit, chunks.codec));
        if (end !== undefined && starts[0] !== end) {
          throw new MokujiError("payload offset chunks are not contiguous");
        }
        end = starts[starts.length - 1];
        chunks.held.set(c, starts);
      }
    }
    return index;
  }

  /** Where block `i` of section `id` is, from that section's offsets, which
   * are checked to lie within it before they are used (SPEC.md §8). */
  private offsetPair(table: Uint8Array, base: number, i: number, id: number): [number, number] {
    if (base + i * 8 + 16 > table.length) throw new MokujiError(`block ${i} has no offset`);
    const view = new DataView(table.buffer, table.byteOffset);
    const start = Number(view.getBigUint64(base + i * 8, true));
    const end = Number(view.getBigUint64(base + i * 8 + 8, true));
    const section = this.section(id);
    // Equal is an empty block, refused as the other readers refuse it.
    if (start >= end || start < section.offset || end > section.offset + section.length) {
      throw new MokujiError(`block ${i} lies outside its section`);
    }
    return [start, end - start];
  }

  /** Refuses a run that does not lie within its own section, though it lie
   * within the file (SPEC.md §8): bytes outside it are some other section's. */
  private checkRun(id: number, offset: number, length: number, what: string): void {
    const section = this.section(id);
    if (offset < section.offset || offset + length > section.offset + section.length) {
      throw new MokujiError(`a ${what} run lies outside its section`);
    }
  }

  /** Blocks of one section by ordinal, a request for each run of neighbours.
   *
   * Blocks are laid end to end, so ordinals that follow one another are one
   * contiguous range of the file, and reading them as one costs a single round
   * trip where reading them apart costs one each. The runs are independent of
   * each other and fetched at once. Returns each block as stored, before its
   * codec is undone.
   */
  private async blockRuns(
    ordinals: Iterable<number>,
    locate: (ordinal: number) => [number, number],
  ): Promise<Map<number, Uint8Array>> {
    const sorted = [...new Set(ordinals)].sort((a, b) => a - b);
    const runs: number[][] = [];
    for (const ordinal of sorted) {
      const run = runs[runs.length - 1];
      if (run && this.coalesce && run[run.length - 1] === ordinal - 1) run.push(ordinal);
      else runs.push([ordinal]);
    }
    const out = new Map<number, Uint8Array>();
    await Promise.all(
      runs.map(async (run) => {
        const [start] = locate(run[0]!);
        const [lastOffset, lastLength] = locate(run[run.length - 1]!);
        // A run is one range only if its blocks follow one another; a file
        // that says otherwise is refused rather than sliced at a negative
        // index (SPEC.md §8).
        const end = lastOffset + lastLength;
        if (end < start) throw new MokujiError("blocks are not laid out in order");
        const bytes = await this.read(start, end - start);
        for (const ordinal of run) {
          const [offset, length] = locate(ordinal);
          if (offset < start || length < 0 || offset + length > end) {
            throw new MokujiError("blocks are not laid out in order");
          }
          out.set(ordinal, bytes.subarray(offset - start, offset - start + length));
        }
      }),
    );
    return out;
  }

  /** Several dictionary blocks, decoded, a request for each run of neighbours. */
  async termBlocks(ordinals: Iterable<number>): Promise<Map<number, TermEntry[]>> {
    const locate = (i: number) => this.offsetPair(this.termBlockOffsets, 0, i, SECTION.TERM_BLOCKS);
    const held = this.heldTermBlocks;
    const raw = held
      ? new Map([...new Set(ordinals)].map((i) => [i, this.heldBlock(held, locate(i))] as const))
      : await this.blockRuns(ordinals, locate);
    const out = new Map<number, TermEntry[]>();
    for (const [ordinal, bytes] of raw) out.set(ordinal, await this.decodeTermBlock(bytes));
    return out;
  }

  async termBlock(ordinal: number): Promise<TermEntry[]> {
    const [offset, length] = this.offsetPair(this.termBlockOffsets, 0, ordinal, SECTION.TERM_BLOCKS);
    const held = this.heldTermBlocks;
    return this.decodeTermBlock(held ? this.heldBlock(held, [offset, length]) : await this.read(offset, length));
  }

  /** A block of the held dictionary, which `offsetPair` has already checked
   * lies within the section. */
  private heldBlock(held: { offset: number; bytes: Uint8Array }, [offset, length]: [number, number]): Uint8Array {
    return held.bytes.subarray(offset - held.offset, offset - held.offset + length);
  }

  private async decodeTermBlock(raw: Uint8Array): Promise<TermEntry[]> {
    const block = await this.unit(raw, this.section(SECTION.TERM_BLOCKS).codec);

    const cursor = new Cursor(block);
    const entryCount = cursor.varint();
    const firstTermId = cursor.varint();
    const hasPositions = Boolean(this.flags & FLAG_HAS_POSITIONS);
    const hasFreqs = Boolean(this.flags & FLAG_HAS_FREQS);
    const entries: TermEntry[] = [];
    let key: Uint8Array = new Uint8Array(0);
    let postingsOffset: number | null = null;
    let positionsOffset: number | null = null;
    // One more than the last document an implied or inline entry named: what
    // an inline entry's first document is written against (SPEC.md §5.3.4).
    let expected = firstTermId;
    for (let i = 0; i < entryCount; i++) {
      const previous = key;
      key = cursor.key(key);
      // A lookup stops at the first term past the one it wants, so a block
      // out of order would hide the terms after it (SPEC.md §5.3.4), as the
      // other readers refuse it.
      if (i > 0 && compare(key, previous) <= 0) {
        throw new MokujiError("terms within a block are not strictly increasing");
      }
      const termId = firstTermId + i;
      const docFreq = cursor.varint();
      const delta = cursor.varint();
      postingsOffset = postingsOffset === null ? delta : postingsOffset + delta;
      const stored = cursor.varint();
      const entry: TermEntry = {
        term: key,
        termId,
        docFreq,
        postingsOffset,
        postingsLength: stored === INLINE ? 0 : stored,
      };
      if (stored === IMPLIED) {
        expected = termId + 1;
      } else if (stored === INLINE) {
        if (docFreq === 0) throw new MokujiError("inline postings name no document");
        const docs = [expected + unzigzag(cursor.varint())];
        for (let j = 1; j < docFreq; j++) docs.push(docs[j - 1]! + cursor.varint() + 1);
        if (docs[0]! < 0 || docs[docs.length - 1]! >= this.numDocs) {
          throw new MokujiError("inline postings name a missing document");
        }
        // As a run's frequencies are read (`group`): one past 2^53 is no
        // number this reader holds exactly, and is refused, which refuses
        // the frequency of 2^64 the Rust reader refuses with it.
        const freqs = docs.map(() => {
          if (!hasFreqs) return 1;
          const stored = cursor.varint();
          if (stored >= 2 ** 53) throw new MokujiError("a frequency exceeds what this reader can hold exactly");
          return stored + 1;
        });
        entry.inline = { docs, freqs };
        expected = docs[docs.length - 1]! + 1;
      }
      if (hasPositions) {
        // Two further varints an entry carries only when the file has
        // positions, which is why the flag is read before any entry is.
        const gap = cursor.varint();
        positionsOffset = positionsOffset === null ? gap : positionsOffset + gap;
        entry.positionsOffset = positionsOffset;
        entry.positionsLength = cursor.varint();
      }
      entries.push(entry);
    }
    return entries;
  }

  /**
   * Whether this file may be read together with `source`, as the file it was
   * built against (SPEC.md §6.1): whether one of its source entries states
   * `source`'s digest, and its length where `source.fileLength` is known. A
   * file bound to nothing is bound to no file, and no file is bound to one
   * without a digest.
   *
   * Both are held once the files are open, so this costs no read. A source
   * entry that is not a map, or whose digest is malformed, makes this throw
   * rather than answer, as the Rust reader does (SPEC.md §6.1).
   */
  boundTo(source: MokujiIndex): boolean {
    const digest = source.digest;
    if (digest === null) return false;
    const entries = field(this.meta, "source");
    let holds = false;
    for (const entry of Array.isArray(entries) ? entries : []) {
      const bound = boundOf(entry);
      if (typeof bound === "string") throw new MokujiError(bound);
      if (
        bound !== null &&
        bound.digest === digest &&
        (source.fileLength === undefined || bound.length === source.fileLength)
      ) {
        holds = true;
      }
    }
    return holds;
  }

  /** One named column of per-document numbers, or undefined.
   *
   * Resident, so this costs no read: the point of the section is that a scorer
   * can weigh many documents before deciding which payloads are worth fetching.
   */
  column(name: string): Column | undefined {
    return this.columns.get(name);
  }

  /** Where a term occurs in each document its postings name.
   *
   * One read, and only for a caller that asks. The run is decoded from the
   * front and the frequencies say how many values belong to each document, so
   * the postings have to be in hand first.
   */
  async positions(entry: TermEntry, postings: Postings): Promise<number[][]> {
    if (!(this.flags & FLAG_HAS_POSITIONS) || !entry.positionsLength) return [];
    const offset = entry.positionsOffset ?? 0;
    this.checkRun(SECTION.POSITIONS, offset, entry.positionsLength, "positions");
    const run = await this.read(offset, entry.positionsLength);
    const cursor = new Cursor(run);
    const out: number[][] = [];
    for (const freq of postings.freqs) {
      let current: number | null = null;
      out.push(
        cursor.values(freq).map((value) => {
          // The first is a position; the rest are gaps less one, so that
          // adjacent occurrences pack to nothing.
          current = current === null ? value : current + value + 1;
          return current;
        }),
      );
    }
    if (cursor.pos !== run.length) throw new MokujiError("trailing bytes in positions run");
    return out;
  }

  /** The dictionary block a term would be in, from the resident index alone. */
  blockFor(term: Uint8Array): number {
    let start = 0;
    for (let i = 0; i < this.boundaries.length; i++) {
      if (compare(this.boundaries[i]!, term) <= 0) start = i;
    }
    return start;
  }

  /** One term, exactly, or null.
   *
   * A prefix scan would answer this, and would cost more: `xn76ur` is a prefix
   * of every cell inside it, so completing it fetches postings for all of them
   * when the caller wanted one. Exactly one block is read, always.
   */
  async exact(termText: string): Promise<TermEntry | null> {
    const term = encoder.encode(termText);
    for (const entry of await this.termBlock(this.blockFor(term))) {
      const order = compare(entry.term, term);
      if (order === 0) return entry;
      if (order > 0) break;
    }
    return null;
  }

  /** Several terms at once, each exactly, in one read per dictionary block.
   *
   * Cells one geohash precision apart are neighbours in the dictionary, so the
   * lookups a point needs usually land in the same block. Asking for them
   * together is the difference between reading it once and reading it twice.
   */
  async exactMany(termTexts: string[]): Promise<(TermEntry | null)[]> {
    const wanted = termTexts.map((t) => {
      const term = encoder.encode(t);
      return { term, block: this.blockFor(term) };
    });
    const blocks = await this.termBlocks(wanted.map((w) => w.block));
    return wanted.map(({ term, block }) => {
      for (const entry of blocks.get(block)!) {
        const order = compare(entry.term, term);
        if (order === 0) return entry;
        if (order > 0) break;
      }
      return null;
    });
  }

  /** Terms beginning with `prefix`, at most `limit` of them; `Infinity` is
   * every one. A limit of zero is asked for nothing, and reads nothing. */
  async prefix(prefixText: string, limit = 20): Promise<TermEntry[]> {
    checkLimit(limit);
    if (limit === 0) return [];
    const prefix = encoder.encode(prefixText);
    let start = 0;
    for (let i = 0; i < this.boundaries.length; i++) {
      if (compare(this.boundaries[i]!, prefix) <= 0) start = i;
    }

    const found: TermEntry[] = [];
    for (let ordinal = start; ordinal < this.blockCount; ordinal++) {
      // Whether the range continues is answerable from the resident index
      // alone, so only the first block is fetched on faith.
      if (ordinal > start && !startsWith(this.boundaries[ordinal]!, prefix)) break;

      let done = false;
      for (const entry of await this.termBlock(ordinal)) {
        if (startsWith(entry.term, prefix)) {
          found.push(entry);
          if (found.length === limit) return found;
        } else if (compare(entry.term, prefix) > 0 && found.length > 0) {
          done = true;
          break;
        }
      }
      if (done) break;
    }
    return found;
  }

  /** Terms beginning with each of several prefixes, every one of them.
   *
   * Which blocks each prefix spans is answerable from the resident index, so
   * all of them are known before any is read, and they are fetched together:
   * a request for each run of neighbouring blocks, however many prefixes fall
   * in it. This is what a query over an area needs — the cells covering it
   * are many short prefixes, mostly in blocks next to one another — and what
   * `prefix`, which walks one prefix a block at a time, would make a request
   * per block per prefix.
   */
  async prefixMany(prefixTexts: string[]): Promise<TermEntry[][]> {
    const prefixes = prefixTexts.map((t) => encoder.encode(t));
    const spans = prefixes.map((prefix) => {
      const start = this.blockFor(prefix);
      let end = start;
      while (end + 1 < this.blockCount && startsWith(this.boundaries[end + 1]!, prefix)) end++;
      return [start, end] as const;
    });
    const ordinals: number[] = [];
    for (const [start, end] of spans) for (let i = start; i <= end; i++) ordinals.push(i);
    const blocks = await this.termBlocks(ordinals);
    return prefixes.map((prefix, at) => {
      const [start, end] = spans[at]!;
      const found: TermEntry[] = [];
      for (let i = start; i <= end; i++) {
        for (const entry of blocks.get(i)!) if (startsWith(entry.term, prefix)) found.push(entry);
      }
      return found;
    });
  }

  /** Terms from `low` to `high`, both inclusive, at most `limit` of them;
   * `Infinity`, without it, is every one. A limit of zero is asked for
   * nothing, and reads nothing; a negative one is refused with a RangeError.
   *
   * The same walk as `prefix`, with a different test for where it stops: the
   * dictionary is sorted, so a range of keys is a run of neighbouring entries,
   * and whether the run continues past a block is answerable from the resident
   * index alone.
   */
  async range(lowText: string, highText: string, limit = Infinity): Promise<TermEntry[]> {
    checkLimit(limit);
    if (limit === 0) return [];
    const low = encoder.encode(lowText);
    const high = encoder.encode(highText);
    const start = this.blockFor(low);

    const found: TermEntry[] = [];
    for (let ordinal = start; ordinal < this.blockCount; ordinal++) {
      if (ordinal > start && compare(this.boundaries[ordinal]!, high) > 0) break;
      for (const entry of await this.termBlock(ordinal)) {
        if (compare(entry.term, high) > 0) return found;
        if (compare(entry.term, low) >= 0) {
          found.push(entry);
          if (found.length === limit) return found;
        }
      }
    }
    return found;
  }

  // The postings a dictionary entry states itself (SPEC.md §5.3.4): inline,
  // or implied — the term names one document, whose ID is the term's own, once.
  implied(entry: TermEntry): Postings {
    if (entry.inline) return entry.inline;
    if (entry.docFreq !== 1) throw new MokujiError("implied postings need a doc_freq of 1");
    if (entry.termId >= this.numDocs) throw new MokujiError("implied postings name a missing document");
    return { docs: [entry.termId], freqs: [1] };
  }

  /** Postings for a contiguous range of entries, in one request — or none. */
  async postingsSpan(entries: TermEntry[]): Promise<Postings[]> {
    if (entries.length === 0) return [];
    // Entries whose postings are implied or inline contribute no bytes, so an
    // index of a dictionary spends no request here at all.
    const stored = entries.filter((e) => e.postingsLength > 0);
    let start = 0;
    let span: Uint8Array | null = null;
    if (stored.length > 0) {
      for (const entry of stored) this.checkRun(SECTION.POSTINGS, entry.postingsOffset, entry.postingsLength, "postings");
      const first = stored[0]!;
      const last = stored[stored.length - 1]!;
      start = first.postingsOffset;
      span = await this.read(start, last.postingsOffset + last.postingsLength - start);
    }

    const hasFreqs = Boolean(this.flags & FLAG_HAS_FREQS);
    return entries.map((entry) => {
      if (entry.postingsLength === 0) return this.implied(entry);
      const at = entry.postingsOffset - start;
      const cursor = new Cursor(span!.subarray(at, at + entry.postingsLength));
      if (cursor.bytes[cursor.pos++] !== 0) throw new MokujiError("unsupported postings codec");
      const count = cursor.varint();
      // As the other readers refuse them (SPEC.md §8): a run of another
      // length than its entry's doc_freq, or naming a document the file
      // does not have, would be answered with documents that are not there.
      if (count !== entry.docFreq) throw new MokujiError("a postings run disagrees with its doc_freq");
      const docs: number[] = [];
      let current: number | null = null;
      // The first value is a document ID; the rest are gaps less one.
      for (const value of cursor.values(count)) {
        current = current === null ? value : current + value + 1;
        if (current >= this.numDocs) throw new MokujiError("a postings run names a document outside the index");
        docs.push(current);
      }
      const freqs = hasFreqs ? cursor.values(count).map((f) => f + 1) : docs.map(() => 1);
      // As the other readers refuse it: a run that says more than it is read as.
      if (cursor.pos !== cursor.bytes.length) throw new MokujiError("trailing bytes in a postings run");
      return { docs, freqs };
    });
  }

  /** Where a payload block lies. In a file with chunked offsets, its chunk has
   * to be held already (`holdChunks`). */
  private payloadBounds(ordinal: number): [number, number] {
    const chunks = this.offsetChunks;
    if (!chunks) return this.offsetPair(this.payloadOffsets!, 12, ordinal, SECTION.PAYLOAD);
    const starts = ordinal < chunks.blockCount ? chunks.held.get(Math.floor(ordinal / chunks.perChunk)) : undefined;
    if (!starts) throw new MokujiError("document has no payload block");
    const i = ordinal % chunks.perChunk;
    return [starts[i]!, starts[i + 1]! - starts[i]!];
  }

  /** Reads the chunks of payload offsets that place these blocks and are not
   * held yet, and holds them for as long as the index lives (SPEC.md
   * §5.5.1a). Nothing to do in a file whose offsets are resident. */
  private async holdChunks(ordinals: Iterable<number>): Promise<void> {
    const chunks = this.offsetChunks;
    if (!chunks) return;
    const wanted: number[] = [];
    for (const ordinal of ordinals) {
      // Before anything is read: no chunk places a block past the last.
      if (ordinal >= chunks.blockCount) throw new MokujiError("document has no payload block");
      const c = Math.floor(ordinal / chunks.perChunk);
      if (!chunks.held.has(c)) wanted.push(c);
    }
    if (wanted.length === 0) return;
    // Block-addressed as the term blocks are, so read the same way: a request
    // for each run of neighbouring chunks, each one unit in the section's codec.
    const header = this.payloadOffsets!;
    const raw = await this.blockRuns(wanted, (c) => {
      if (c >= chunks.count) throw new MokujiError("document has no payload block");
      return this.offsetPair(header, 16, c, SECTION.PAYLOAD_OFFSET_CHUNKS);
    });
    for (const [c, bytes] of raw) {
      const starts = chunks.decode(c, await this.unit(bytes, chunks.codec));
      // The blocks run on from one chunk to the next (SPEC.md §5.5.1a), which
      // reading neighbouring blocks in one request relies on: checked against
      // each neighbour held.
      const before = chunks.held.get(c - 1);
      const after = chunks.held.get(c + 1);
      if (
        (before && before[before.length - 1] !== starts[0]) ||
        (after && after[0] !== starts[starts.length - 1])
      ) {
        throw new MokujiError("payload offset chunks are not contiguous");
      }
      chunks.held.set(c, starts);
    }
  }

  /** Every payload block `docs` fall in, read and decompressed, by ordinal. */
  private async payloadBlocks(docs: number[], perBlock: number): Promise<Map<number, Uint8Array>> {
    // Every block the documents fall in, fetched at once. They are independent
    // of each other, so reading them one after another would cost a round
    // trip each for nothing: measured over the network, ten results in eight
    // blocks took 273 ms in sequence against one round trip in parallel.
    // Neighbouring blocks are one range of the file and read as one. In a file
    // with chunked offsets, every chunk placing them is read first, at once:
    // one round more however many chunks (SPEC.md §4).
    const ordinals = docs.map((doc) => Math.floor(doc / perBlock));
    await this.holdChunks(ordinals);
    const raw = await this.blockRuns(ordinals, (i) => this.payloadBounds(i));
    const blocks = new Map<number, Uint8Array>();
    for (const [ordinal, bytes] of raw) {
      blocks.set(ordinal, await this.unit(bytes, this.section(SECTION.PAYLOAD).codec));
    }
    return blocks;
  }

  /** Payload for documents as the bytes stored, for a file whose payload is
   * opaque (SPEC.md §5.5.2): what `payloadSpan` would decode as text, which
   * binary payload is not. Empty when the file has no payload; refused when
   * its payload is integers. */
  async payloadBytes(docs: number[]): Promise<Uint8Array[]> {
    if (!(this.flags & FLAG_HAS_PAYLOAD) || !this.payloadOffsets) return docs.map(() => new Uint8Array(0));
    if (this.payloadOffsets[0] !== PAYLOAD_OPAQUE) throw new MokujiError("the payload is not opaque bytes");
    const perBlock = new DataView(this.payloadOffsets.buffer, this.payloadOffsets.byteOffset).getUint32(4, true);
    const blocks = await this.payloadBlocks(docs, perBlock);
    return docs.map((doc) => {
      const cursor = new Cursor(blocks.get(Math.floor(doc / perBlock))!);
      const count = cursor.varint();
      const index = doc % perBlock;
      if (index >= count) throw new MokujiError("payload block is shorter than expected");
      for (let i = 0; ; i++) {
        const length = cursor.varint();
        if (cursor.pos + length > cursor.bytes.length) throw new MokujiError("payload entry runs past its block");
        if (i === index) return cursor.bytes.slice(cursor.pos, cursor.pos + length);
        cursor.pos += length;
      }
    });
  }

  /** An application-defined section (SPEC.md §5.2), as `addSection` wrote
   * it: its bytes, decompressed if its codec says so, in one read, which
   * `stats` counts, and no read for an empty section; null when the file
   * has none by that identifier. What the bytes mean is the application's,
   * or a profile's, to say. Refused for an identifier below 0x8000, which
   * this specification reserves. */
  async applicationSection(id: number): Promise<Uint8Array | null> {
    if (!(Number.isInteger(id) && id >= APPLICATION_MIN && id <= 0xffff)) {
      const shown = Number.isInteger(id) && id >= 0 ? `0x${id.toString(16).padStart(4, "0")}` : String(id);
      throw new MokujiError(`section ${shown} is not an application's: they are 0x8000 to 0xffff`);
    }
    const section = this.sections.get(id);
    if (!section) return null;
    // Refused before the read, as every reader refuses it, so that a codec
    // this reader cannot decode costs nothing; and no read for no bytes.
    if (section.codec !== CODEC_RAW && section.codec !== CODEC_DEFLATE) await this.unit(new Uint8Array(0), section.codec);
    if (section.length === 0) return new Uint8Array(0);
    // A copy, so that a caller may view it as wider numbers from offset 0,
    // and keep it apart from the source's own buffer. Not `.slice()`: on a
    // Node Buffer, which a source may return, that is a view.
    return new Uint8Array(await this.unit(await this.read(section.offset, section.length), section.codec));
  }

  /** @internal Payload for documents, as `as` asks. */
  async payloadsAs<P extends PayloadAs>(docs: number[], as: P): Promise<PayloadOf<P>[]> {
    return (as === "bytes" ? await this.payloadBytes(docs) : await this.payloadSpan(docs)) as PayloadOf<P>[];
  }

  /** Payload for documents, as text: opaque bytes decoded, or integers written
   * out against the scale the file declares. */
  async payloadSpan(docs: number[]): Promise<string[]> {
    if (!(this.flags & FLAG_HAS_PAYLOAD) || !this.payloadOffsets) return docs.map(() => "");
    const header = this.payloadOffsets;
    const view = new DataView(header.buffer, header.byteOffset);
    const codec = header[0];
    const valuesPerDoc = header[1]!;
    // A signed byte: the stored integers stand for value * 10^exponent.
    const exponent = (header[2]! << 24) >> 24;
    const perBlock = view.getUint32(4, true);

    const blocks = await this.payloadBlocks(docs, perBlock);

    const out: string[] = [];
    for (const doc of docs) {
      const ordinal = Math.floor(doc / perBlock);
      const cached = blocks.get(ordinal)!;

      const cursor = new Cursor(cached);
      const count = cursor.varint();
      const index = doc % perBlock;
      if (index >= count) throw new MokujiError("payload block is shorter than expected");

      if (codec === PAYLOAD_OPAQUE) {
        for (let i = 0; i < count; i++) {
          const length = cursor.varint();
          if (i === index) {
            out.push(utf8.decode(cached.subarray(cursor.pos, cursor.pos + length)));
            break;
          }
          cursor.pos += length;
        }
      } else if (codec === PAYLOAD_DELTA_INTS) {
        // Every entry up to the wanted one has to be decoded, because each is a
        // difference from the one before it. A block is what gets fetched
        // anyway, and it is sized so that this is cheap.
        // In bigints, so that a value past 2^53 comes out exactly, and each
        // sum wraps at 64 bits as the writer wrapped the difference that made
        // it (SPEC.md §5.5.3), so that it reads as the other readers read it.
        const values = new Array<bigint>(valuesPerDoc).fill(0n);
        for (let entry = 0; entry <= index; entry++) {
          for (let i = 0; i < valuesPerDoc; i++) {
            const raw = cursor.varintBig();
            const delta = raw & 1n ? -((raw + 1n) >> 1n) : raw >> 1n;
            values[i] = entry === 0 ? delta : BigInt.asIntN(64, values[i]! + delta);
          }
        }
        out.push(values.map((v) => scaled(v, exponent)).join(","));
      } else {
        throw new MokujiError(`payload codec ${codec} is not implemented here`);
      }
    }
    return out;
  }

  /** Documents ranked by BM25 over the terms the query becomes.
   *
   * The same ranking as `mokuji search`: Robertson–Spärck Jones idf, `k1` of
   * 1.2, `b` from `lengthNorm`, a union scored over the terms a document
   * actually has, and ties broken by document ID. Without document lengths the
   * order is by document ID and the scores are null.
   *
   * One request per run of dictionary blocks the terms fall in, then one per
   * term whose postings are stored as a run, then the payload of the first
   * `limit`, as text unless `payloadAs` asks for bytes.
   */
  async search<P extends PayloadAs = "text">(
    query: string,
    options: SearchOptions & PayloadOptions<P> = {},
  ): Promise<SearchResult<PayloadOf<P>>> {
    const as = payloadAsOf(options) as P;
    const limit = options.limit ?? 10;
    checkLimit(limit);
    const split = SPLITTERS[this.tokenizerId] ?? ((q: string) => [q]);
    const terms = split(query);
    if (limit === 0) {
      // Asked for nothing: what the options refuse is refused all the same,
      // and otherwise nothing is read.
      this.refuse(terms, options);
      return { terms, probed: [], skipped: 0, matched: 0, results: [] };
    }
    const { ranked, probed, skipped } = await this.rank(terms, options);
    const shown = ranked.slice(0, limit);
    const ascending = shown.map((r) => r.doc).sort((a, b) => a - b);
    const payloads = await this.payloadsAs(ascending, as);
    const byDoc = new Map<number, PayloadOf<P>>(ascending.map((doc, i) => [doc, payloads[i]!]));
    return {
      terms,
      probed,
      skipped,
      matched: ranked.length,
      results: shown.map((r) => ({ ...r, payload: byDoc.get(r.doc)! })),
    };
  }

  /** Every document `terms` match, best first, without reading any payload:
   * the half of `search` before it, for a caller that decides what to show
   * by something of its own. `terms` are already split by the file's
   * tokenizer; `limit` is not used. */
  async rank(terms: string[], options: SearchOptions = {}): Promise<Ranking> {
    const { any = false, probe, lengthNorm = 0.75, filter, phrase = false } = options;
    const column = this.refuse(terms, options);
    const none: Ranking = { ranked: [], probed: [], skipped: 0 };
    if (terms.length === 0) return none;

    const found = await this.exactMany(terms);
    // Each with its place in the query, which a phrase is tested against.
    let present: { term: string; at: number; entry: TermEntry }[] = [];
    for (let i = 0; i < terms.length; i++) {
      const entry = found[i];
      if (entry) present.push({ term: terms[i]!, at: i, entry });
      // A term nobody wrote down cannot be in an intersection.
      else if (!any) return none;
    }
    if (present.length === 0) return none;

    // Rarest first: a term matching few documents says the most about which
    // ones, and costs the least to say it. Stable, as the CLI's sort is.
    let skipped = 0;
    if (probe !== undefined) {
      present = present
        .map((p, i) => ({ p, i }))
        .sort((a, b) => a.p.entry.docFreq - b.p.entry.docFreq || a.i - b.i)
        .map(({ p }) => p);
      skipped = Math.max(0, present.length - probe);
      present = present.slice(0, probe);
      // probe: 0 reads no postings, so nothing can be matched.
      if (present.length === 0) return { ...none, skipped };
    }
    const runs = await Promise.all(
      present.map(async ({ entry }) => (await this.postingsSpan([entry]))[0]!),
    );
    const probed = present.map(({ term, entry }) => ({ term, docFreq: entry.docFreq }));

    let matched: number[];
    if (any) {
      matched = [...new Set(runs.flatMap((r) => r.docs))].sort((a, b) => a - b);
    } else {
      const rest = runs.slice(1).map((r) => new Set(r.docs));
      matched = runs[0]!.docs.filter((doc) => rest.every((s) => s.has(doc)));
    }
    if (filter) matched = matched.filter(filter);
    if (phrase && matched.length > 0) matched = await this.phrased(matched, present, runs);

    let ranked: { doc: number; score: number | null }[];
    if (!this.docLengths) {
      ranked = matched.map((doc) => ({ doc, score: null }));
    } else {
      const lengths = this.docLengths;
      const n = this.numDocs;
      const avgdl = Math.max(n === 0 ? 1 : this.sumDoclen / n, 1);
      const K1 = 1.2;
      const b = lengthNorm;
      const at = runs.map((r) => new Map(r.docs.map((doc, i) => [doc, r.freqs[i]!])));
      ranked = matched.map((doc) => {
        const dl = lengths[doc] ?? 0;
        let score = 0;
        present.forEach(({ entry }, i) => {
          const tf = at[i]!.get(doc);
          if (tf === undefined) return;
          const df = entry.docFreq;
          const idf = Math.log((n - df + 0.5) / (df + 0.5) + 1);
          score += (idf * (tf * (K1 + 1))) / (tf + K1 * (1 - b + (b * dl) / avgdl));
        });
        if (column) score += Math.log(1 + Math.max(column.values[doc] ?? 0, 0));
        return { doc, score };
      });
      ranked.sort((x, y) => y.score! - x.score! || x.doc - y.doc);
    }
    return { ranked, probed, skipped };
  }

  /** What a search is refused for before anything is read, in the order the
   * other readers check it: a column the file lacks, a phrase in a file
   * without positions, a boost in a file without document lengths, which has
   * no score to add it to, and a probe that would leave an intersection short
   * of a term. Returns the column to boost by. */
  private refuse(terms: string[], options: SearchOptions): Column | undefined {
    const { any = false, probe, boost, phrase = false } = options;
    const column = boost === undefined ? undefined : this.column(boost);
    if (boost !== undefined && !column) throw new NoColumnError(boost);
    if (phrase && !(this.flags & FLAG_HAS_POSITIONS)) {
      throw new MokujiError("this index carries no positions, so it cannot test a phrase");
    }
    if (column && !this.docLengths) {
      throw new MokujiError("this index carries no document lengths, so it has no scores to boost");
    }
    if (probe !== undefined) checkLimit(probe, "probe");
    if (!any && probe !== undefined && probe < terms.length) {
      throw new MokujiError("a probe leaving out terms needs `any`: an intersection needs every term");
    }
    return column;
  }

  /** The documents in which the terms read occur at consecutive positions, in
   * the order they were typed: some position `p` at which each term, typed at
   * `at` in the query, occurs at `p + at`. A document lacking one of them —
   * possible in a union — is not a phrase. One read per term, a term asked
   * twice read once. */
  private async phrased(
    matched: number[],
    present: { term: string; at: number; entry: TermEntry }[],
    runs: Postings[],
  ): Promise<number[]> {
    const read = new Map<string, Promise<number[][]>>();
    const places = await Promise.all(
      present.map(({ term, entry }, i) => {
        if (!read.has(term)) read.set(term, this.positions(entry, runs[i]!));
        return read.get(term)!;
      }),
    );
    // A row per document the postings name, or the file contradicts itself.
    places.forEach((rows, i) => {
      if (rows.length !== runs[i]!.docs.length) throw new MokujiError("positions disagree with the postings");
    });
    const where = runs.map((r) => new Map(r.docs.map((doc, i) => [doc, i])));
    return matched.filter((doc) => {
      const at = present.map((_, i) => {
        const row = where[i]!.get(doc);
        return row === undefined ? null : new Set(places[i]![row]);
      });
      if (at.some((p) => p === null)) return false;
      const first = present[0]!.at;
      return [...at[0]!].some((q) => present.every(({ at: k }, i) => at[i]!.has(q - first + k)));
    });
  }

  /** The first `limit` documents for what has been typed.
   *
   * From the completions section when the prefix has an entry that reaches
   * the limit — or lists fewer than it may, so lists them all — which costs no
   * request before the payload. Otherwise every term the prefix matches, whose
   * runs are united and returned in document order. The payload is text
   * unless `payloadAs` asks for bytes. A limit of zero is asked for nothing,
   * and reads nothing; a negative one is refused with a RangeError.
   */
  async complete<P extends PayloadAs = "text">(
    typed: string,
    limit = 10,
    options: PayloadOptions<P> = {},
  ): Promise<Completion<PayloadOf<P>>> {
    const as = payloadAsOf(options) as P;
    checkLimit(limit);
    const normalized = this.normalize(typed);
    const { docs, fromTable } = await this.completeDocs(normalized, limit);
    const requestsBeforePayload = this.stats.requests;
    const payloads = await this.payloadsAs(docs, as);
    return { normalized, fromTable, docs, payloads, requestsBeforePayload };
  }

  /** `complete` for a prefix already normalized, without the payload. */
  async completeDocs(normalized: string, limit: number): Promise<{ docs: number[]; fromTable: boolean }> {
    checkLimit(limit);
    if (limit === 0) return { docs: [], fromTable: false };
    const listed = this.completions?.entries.get(byteKey(encoder.encode(normalized)));
    if (listed && this.completions && (limit <= listed.length || listed.length < this.completions.docsPerEntry)) {
      return { docs: listed.slice(0, limit), fromTable: true };
    }
    const entries = await this.prefix(normalized, Infinity);
    const postings = await this.postingsSpan(entries);
    const docs = [...new Set(postings.flatMap((p) => p.docs))].sort((a, b) => a - b).slice(0, limit);
    return { docs, fromTable: false };
  }

  /** Complete a prefix, returning every matching document with its payload.
   *
   * The query goes through the index's own tokenizer first. Without that, an
   * index built from `一丁目` is unreachable by anyone typing `一丁目`. The
   * payload is text unless `payloadAs` asks for bytes.
   *
   * `limit` counts terms, not documents: a term that names several documents
   * returns all of them, so there can be more results than `limit`. A limit
   * of zero is asked for nothing, and reads nothing; a negative one is
   * refused with a RangeError.
   */
  async lookup<P extends PayloadAs = "text">(
    prefixText: string,
    limit = 20,
    options: PayloadOptions<P> = {},
  ): Promise<{ normalized: string; results: { term: string; doc: number; payload: PayloadOf<P> }[] }> {
    const as = payloadAsOf(options) as P;
    checkLimit(limit);
    const normalized = this.normalize(prefixText);
    const entries = await this.prefix(normalized, limit);
    const postings = await this.postingsSpan(entries);

    // A term may name more than one document — in a dictionary it never does,
    // but `tiny` is not a dictionary, and returning only the first would drop
    // results silently. Documents are collected in ascending order so that the
    // payload reads share blocks.
    const wanted = [...new Set(postings.flatMap((p) => p.docs))].sort((a, b) => a - b);
    const payloads = new Map<number, PayloadOf<P>>();
    const fetched = await this.payloadsAs(wanted, as);
    wanted.forEach((doc, i) => payloads.set(doc, fetched[i]!));

    const results: { term: string; doc: number; payload: PayloadOf<P> }[] = [];
    entries.forEach((entry, i) => {
      for (const doc of postings[i]!.docs) {
        results.push({ term: utf8.decode(entry.term), doc, payload: payloads.get(doc)! });
      }
    });
    return { normalized, results };
  }
}

/** What `MokujiIndex.complete` found, and how. */
export interface Completion<T = string> {
  normalized: string;
  /** Whether the completions section answered, at no read before the payload. */
  fromTable: boolean;
  docs: number[];
  payloads: T[];
  requestsBeforePayload: number;
}

// --- a collection ---------------------------------------------------------

/** One document of a collection: its segment, and its ID there. */
export interface Hit {
  segment: number;
  doc: number;
}

/** What a collection's search found: in collection order, unranked. */
export interface CollectionSearch<T = string> {
  /** The terms the query became. */
  terms: string[];
  /** Every live document holding all of them. */
  matched: number;
  /** The first `limit`, segment by segment, each in document order. */
  hits: Hit[];
  payloads: T[];
}

/** What a collection's completion found, and how. */
export interface CollectionCompletion<T = string> {
  normalized: string;
  hits: Hit[];
  consulted: { segment: number; fromTable: boolean }[];
  payloads: T[];
  requestsBeforePayload: number;
}

/** What a manifest says of one segment, against the file opened for it. */
/** Countries as a manifest writes them (MANIFEST.md §2): two ASCII letters,
 * upper-cased, so that `jp` finds the segments of `JP`. */
function countryCodes(countries: string[]): string[] {
  return countries.map((code) => {
    if (typeof code !== "string" || !/^[A-Za-z]{2}$/.test(code)) {
      throw new RangeError(`a country is two ASCII letters, an ISO 3166-1 alpha-2 code, not ${JSON.stringify(code)}`);
    }
    return code.toUpperCase();
  });
}

function checkSegment(s: Manifest["segments"][number], index: MokujiIndex): void {
  // A reader MUST reject a segment whose length differs from the manifest's
  // (MANIFEST.md §2), so one whose source cannot say its length, which
  // could be any length, is refused as well rather than taken on trust.
  if (index.fileLength === undefined) {
    throw new MokujiError(`${s.path} cannot be checked against the ${s.length} bytes the manifest says: its source does not say its length`);
  }
  if (index.fileLength !== s.length) {
    throw new MokujiError(`${s.path} is ${index.fileLength} bytes, not the ${s.length} the manifest says`);
  }
  const deletes = s.deletes ?? [];
  if (deletes.some((d, j) => d >= index.numDocs || (j > 0 && d <= deletes[j - 1]!))) {
    throw new MokujiError(`${s.path} has deletes that are out of order or out of range`);
  }
}

/**
 * A collection: segments in a manifest's order, less their deletes
 * (MANIFEST.md). Every segment is an ordinary Mokuji file, opened on its own.
 */
export class MokujiCollection {
  readonly deletes: Set<number>[];
  /** How many segments the manifest lists, before a region left some out. */
  manifestSegments: number;

  /** Use `open`, or `of` for files already open. */
  private constructor(
    /** The manifest the collection was made from; null for one of files. */
    readonly manifest: Manifest | null,
    readonly segments: MokujiIndex[],
  ) {
    this.deletes = segments.map((_, i) => new Set(manifest?.segments[i]?.deletes ?? []));
    this.manifestSegments = manifest ? manifest.segments.length : segments.length;
  }

  /**
   * Files already open, as a collection in the order given: with a manifest,
   * the one that lists them, in the same order, whose deletes then apply;
   * without one, a collection of whole files — one file asked as a
   * collection is asked, say. Checks each file against what the manifest
   * says of it, and that all were tokenized alike, as `open` does, and reads
   * nothing; the manifest itself is taken as given, as `parseManifest` or
   * `checkManifest` left it, since one restricted by `within` may list none.
   */
  static of(segments: MokujiIndex[], manifest: Manifest | null = null): MokujiCollection {
    if (manifest && segments.length !== manifest.segments.length) {
      throw new MokujiError(`${manifest.segments.length} segments listed and ${segments.length} given`);
    }
    const name = (i: number) => manifest?.segments[i]!.path ?? `segment ${i}`;
    if (manifest) for (const [i, index] of segments.entries()) checkSegment(manifest.segments[i]!, index);
    // A query has to mean the same thing in every segment.
    const tokenizer = JSON.stringify(field(segments[0]?.meta, "tokenizer"));
    for (const [i, index] of segments.entries()) {
      if (JSON.stringify(field(index.meta, "tokenizer")) !== tokenizer) {
        throw new MokujiError(`${name(i)} was tokenized differently from the first segment`);
      }
    }
    return new MokujiCollection(manifest, segments);
  }

  /**
   * Opens the manifest at `url` and every segment it names, at once: they are
   * independent, so opening them costs one round trip however many there are.
   * `sourceFor(url)` may supply a byte source instead of fetching, and
   * `fetch` what fetches the manifest and the segments in place of the global
   * one. The manifest is checked as `parseManifest` checks it. Each of
   * `countries` is two ASCII letters, taken in either case; anything else is
   * refused with a RangeError before anything is read, where it would
   * otherwise match no region and leave out every segment that states one.
   */
  static async open(
    url: string | Manifest,
    sourceFor: (url: string) => string | Source | Blob = (u) => u,
    { countries = null, fetch: fetchUrl }: { countries?: string[] | null; fetch?: typeof fetch } = {},
  ): Promise<MokujiCollection> {
    if (countries) countries = countryCodes(countries);
    let manifest: Manifest;
    if (typeof url === "string") {
      const response = await (fetchUrl ?? globalThis.fetch)(url, { cache: "no-store" });
      if (!response.ok) throw new MokujiError(`manifest: ${url} answered ${response.status}`);
      manifest = parseManifest(await response.text());
    } else {
      manifest = checkManifest(url);
    }
    const listed = manifest.segments.length;
    // About a place: only the segments whose region includes it, and those
    // with none (MANIFEST.md §7). The others are never opened.
    if (countries) manifest = within(manifest, countries);
    const here = (globalThis as { location?: { href: string } }).location?.href;
    const base = typeof url === "string" ? new URL(url, here) : null;
    const segments = await Promise.all(
      manifest.segments.map(async (s) => {
        // The manifest says each file's length, so even a URL is opened with a
        // read sized to it. A source that says its length is read as its
        // length says, and one that cannot is refused below.
        const source = sourceFor(base ? new URL(s.path, base).href : s.path);
        const index = await MokujiIndex.open(source, { fetch: fetchUrl, expectedLength: s.length });
        // As each opens, so that a file the manifest misdescribes is refused
        // without waiting on the rest; `of` checks it again, at no cost.
        checkSegment(s, index);
        return index;
      }),
    );
    const collection = MokujiCollection.of(segments, manifest);
    collection.manifestSegments = listed;
    return collection;
  }

  resetStats(): void {
    for (const index of this.segments) index.resetStats();
  }

  /** Requests and bytes, summed; and the most requests any one segment made. */
  get stats(): Stats & { roundTrips: number } {
    const per = this.segments.map((s) => s.stats);
    return {
      requests: per.reduce((a, s) => a + s.requests, 0),
      bytes: per.reduce((a, s) => a + s.bytes, 0),
      roundTrips: Math.max(0, ...per.map((s) => s.requests)),
    };
  }

  /** What a query goes through, the same in every segment. A collection with
   * no segment, which a region can leave, has no tokenizer, and takes the
   * text as typed; it answers every query with nothing. */
  normalize(typed: string): string {
    return this.segments[0]?.normalize(typed) ?? typed;
  }

  /** One segment's first `need` live documents: the entry, then all it
   * lists, then as many again as the segment has deletes (MANIFEST.md §3.2). */
  async liveIn(at: number, normalized: string, need: number): Promise<{ live: number[]; fromTable: boolean }> {
    this.segmentAt(at);
    checkLimit(need, "need");
    const index = this.segments[at]!;
    const deleted = this.deletes[at]!;
    const listed = index.completions?.docsPerEntry ?? 0;
    let fromTable = true;
    let live: number[] = [];
    for (const ask of [need, Math.max(listed, need), need + deleted.size]) {
      const found = await index.completeDocs(normalized, ask);
      fromTable &&= found.fromTable;
      live = found.docs.filter((d) => !deleted.has(d));
      if (live.length >= need || found.docs.length < ask) break;
    }
    return { live: live.slice(0, need), fromTable };
  }

  /** The first `limit` live documents, in collection order, with their
   * payload as text unless `payloadAs` asks for bytes. A limit of zero is
   * asked for nothing, and reads nothing; a negative one is refused with a
   * RangeError. */
  async complete<P extends PayloadAs = "text">(
    typed: string,
    limit = 10,
    options: PayloadOptions<P> = {},
  ): Promise<CollectionCompletion<PayloadOf<P>>> {
    const as = payloadAsOf(options) as P;
    checkLimit(limit);
    const normalized = this.normalize(typed);
    const hits: Hit[] = [];
    const consulted: { segment: number; fromTable: boolean }[] = [];
    for (let at = 0; at < this.segments.length && hits.length < limit; at++) {
      const { live, fromTable } = await this.liveIn(at, normalized, limit - hits.length);
      consulted.push({ segment: at, fromTable });
      for (const doc of live) hits.push({ segment: at, doc });
    }
    const requestsBeforePayload = this.stats.requests;
    return { normalized, hits, consulted, payloads: await this.payloads(hits, { payloadAs: as }), requestsBeforePayload };
  }

  /** Every segment's own first `limit`, asked at once, for a caller that
   * ranks across segments by a score of its own (MANIFEST.md §3.3). The
   * payload is text unless `payloadAs` asks for bytes. A limit of zero is
   * asked for nothing: no segment is consulted, and nothing is read. A
   * negative one is refused with a RangeError. */
  async candidates<P extends PayloadAs = "text">(
    typed: string,
    limit = 10,
    options: PayloadOptions<P> = {},
  ): Promise<CollectionCompletion<PayloadOf<P>>> {
    const as = payloadAsOf(options) as P;
    checkLimit(limit);
    const normalized = this.normalize(typed);
    const asked = limit === 0 ? [] : this.segments;
    const lists = await Promise.all(asked.map((_, at) => this.liveIn(at, normalized, limit)));
    const hits = lists.flatMap(({ live }, segment) => live.map((doc) => ({ segment, doc })));
    const requestsBeforePayload = this.stats.requests;
    return {
      normalized,
      hits,
      consulted: lists.map(({ fromTable }, segment) => ({ segment, fromTable })),
      payloads: await this.payloads(hits, { payloadAs: as }),
      requestsBeforePayload,
    };
  }

  /**
   * The live documents holding every term the query becomes, in collection
   * order, and the payload of the first `limit`. Unranked: scores are not
   * comparable across segments (MANIFEST.md §3.3), so order is the
   * collection's. Each segment is asked on its own, at what a search of it
   * alone costs, and the segments at once. The payload is text unless
   * `payloadAs` asks for bytes. A limit of zero is asked for nothing: nothing
   * is read, and `matched` is zero too. A negative one is refused with a
   * RangeError.
   */
  async search<P extends PayloadAs = "text">(
    query: string,
    limit = 10,
    options: PayloadOptions<P> = {},
  ): Promise<CollectionSearch<PayloadOf<P>>> {
    const as = payloadAsOf(options) as P;
    checkLimit(limit);
    const first = this.segments[0];
    // With no segment there is no tokenizer to ask, and the query is one term.
    const split = (first && SPLITTERS[first.tokenizerId]) ?? ((q: string) => [q]);
    const terms = split(query);
    if (limit === 0) return { terms, matched: 0, hits: [], payloads: [] };
    const lists = await Promise.all(
      this.segments.map(async (index, at): Promise<Hit[]> => {
        // One term at a time, in the order typed, as the Rust reader asks: a
        // term the segment never wrote down, or an intersection already
        // empty, ends the segment without reading the rest.
        let matched: number[] | null = null;
        for (const term of terms) {
          const entry = await index.exact(term);
          if (!entry) return [];
          const docs = new Set((await index.postingsSpan([entry]))[0]!.docs);
          matched = matched === null ? [...docs] : matched.filter((doc) => docs.has(doc));
          if (matched.length === 0) return [];
        }
        const deleted = this.deletes[at]!;
        return (matched ?? []).filter((doc) => !deleted.has(doc)).map((doc) => ({ segment: at, doc }));
      }),
    );
    const all = lists.flat();
    const hits = all.slice(0, limit);
    return { terms, matched: all.length, hits, payloads: await this.payloads(hits, { payloadAs: as }) };
  }

  /** Refuses a segment the collection does not have, rather than reading
   * past its list or answering nothing for it. */
  private segmentAt(at: number): void {
    if (!Number.isInteger(at) || at < 0 || at >= this.segments.length) {
      throw new MokujiError(`the collection has no segment ${at}`);
    }
  }

  /** Payload for hits, one span per segment, in the hits' order: text unless
   * `payloadAs` asks for bytes. A hit is read as given, deleted or not:
   * `search` and `complete` leave deleted documents out, and a hit kept from a
   * collection opened on an earlier manifest is the caller's to drop. */
  async payloads<P extends PayloadAs = "text">(hits: Hit[], options: PayloadOptions<P> = {}): Promise<PayloadOf<P>[]> {
    const as = payloadAsOf(options) as P;
    // A segment with no hit is not asked, so with no hits integer payload is
    // not refused for bytes, as an index asked for none refuses it.
    for (const hit of hits) this.segmentAt(hit.segment);
    const out = new Array<PayloadOf<P>>(hits.length);
    await Promise.all(
      this.segments.map(async (index, at) => {
        const mine = hits.map((h, i): [Hit, number] => [h, i]).filter(([h]) => h.segment === at);
        if (mine.length === 0) return;
        mine.sort(([a], [b]) => a.doc - b.doc);
        const payloads = await index.payloadsAs(mine.map(([h]) => h.doc), as);
        mine.forEach(([, i], j) => (out[i] = payloads[j]!));
      }),
    );
    return out;
  }

  /** Each segment's credit, once each, for a page that shows results. */
  get attributions(): string[] {
    return [...new Set(this.segments.map((s) => s.attribution).filter((a): a is string => Boolean(a)))];
  }
}
