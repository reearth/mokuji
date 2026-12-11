// The writer of static-embedding files (PROFILES.md, Candidates): a
// SentencePiece Unigram vocabulary and its vectors, already parsed, as one
// file, a piece a document. Parsing a model's own files is the caller's, so
// that the engine is bound to no one format.

import { MokujiBuilder, encodeMetadata, writeParams } from "../writer.js";
import type { Metadata } from "../writer.js";
import { EmbedError, MAX_LENGTH, PROFILE, isWhitespace, vectorBytes } from "./profile.js";
import type { Quantization } from "./profile.js";

/** A piece of the vocabulary. */
export interface PieceInput {
  piece: string;
  /** Its ID in the vocabulary, the row of its vector. */
  id: number;
  score: number;
}

/** An added token: matched in the text as given, before the normalizers. */
export interface AddedInput {
  content: string;
  id: number;
  /** Whether it takes the whitespace to its left with it. */
  lstrip: boolean;
  /** Whether it takes the whitespace to its right with it. */
  rstrip: boolean;
}

export type Normalizer = "nmt" | "nfkc" | "lowercase";
export type Prepend = "always" | "first" | "never";

export interface EmbeddingInput {
  pieces: PieceInput[];
  /** The model's vectors, a row of `width` by ID. */
  vectors: ArrayLike<number>;
  /** The model's dimensions, a row's length. */
  width: number;
  /** The dimensions written: the first `dims` of each row. `width`. */
  dims?: number;
  /** `f32`, as the model has them, or `int8`, each vector scaled by its
   * largest magnitude. `f32`. */
  quantization?: Quantization;
  /** The unknown piece's ID; the score of an unknown character is the least
   * of the pieces', minus 10, as Hugging Face's `tokenizers` scores it. The
   * pieces are every entry of the vocabulary, the unknown piece's too. */
  unknownId: number;
  added: AddedInput[];
  normalizers: Normalizer[];
  /** The character a space becomes, `▁`, and where it is put in front. */
  metaspace: { replacement: string; prepend: Prepend };
  /** Documents per payload block. 1: a text reads a few vectors, scattered
   * over the file, and a block of more would read its neighbours with each. */
  docsPerPayloadBlock?: number;
  /** The rest of the metadata. The tokenizer is `identity` and the profile
   * `x-static-embedding`, the static-embedding candidate's private
   * identifier. */
  metadata: Omit<Metadata, "tokenizerId" | "profile">;
}

const encoder = new TextEncoder();
// ignoreBOM: a text that starts with U+FEFF keeps it, and is well-formed.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

const isUint = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const NORMALIZERS: readonly string[] = ["nmt", "nfkc", "lowercase"];
const PREPEND: readonly string[] = ["always", "first", "never"];

/** A static-embedding file holding `input`'s pieces and vectors. */
export async function writeEmbedding(input: EmbeddingInput): Promise<Uint8Array> {
  const { pieces, vectors, width, added, unknownId, normalizers, metaspace } = input;
  const refuse = (what: string): never => {
    throw new EmbedError(`the embedding cannot be written: ${what}`);
  };
  if (!(isUint(width) && width >= 1)) refuse("the width is at least 1");
  const rows = Math.floor(vectors.length / width);
  if (vectors.length !== rows * width) refuse("the vectors are not rows of the width");
  const dims = input.dims ?? width;
  if (!(isUint(dims) && dims >= 1 && dims <= width)) refuse("dims is from 1 to the width");
  const quantization = input.quantization ?? "f32";
  if (quantization !== "f32" && quantization !== "int8") refuse("the quantization is f32 or int8");
  const docsPerPayloadBlock = input.docsPerPayloadBlock ?? 1;
  if (!(isUint(docsPerPayloadBlock) && docsPerPayloadBlock >= 1)) refuse("documents per payload block is at least 1");
  if (!Array.isArray(normalizers) || !normalizers.every((n) => NORMALIZERS.includes(n))) refuse("a normalizer is not nmt, nfkc or lowercase");
  if (
    typeof metaspace?.replacement !== "string" ||
    [...metaspace.replacement].length !== 1 ||
    !PREPEND.includes(metaspace.prepend)
  ) {
    refuse("the metaspace is a character and always, first or never");
  }
  if (pieces.length === 0) refuse("there are no pieces");
  const row = (n: number) => {
    if (!(isUint(n) && n < rows)) refuse("an ID is not a row of the vectors");
  };
  // An ID may be both a piece's and an added token's, or the unknown
  // piece's: `<s>` and `<unk>` are in the vocabulary, and a split may choose
  // them where the normalizers make them, as from `＜ｓ＞`.
  const unique = (list: number[], what: string) => {
    list.forEach(row);
    if (new Set(list).size !== list.length) refuse(`two ${what} have one ID`);
  };
  unique(
    pieces.map((p) => p.id),
    "pieces",
  );
  unique(
    added.map((a) => a.id),
    "added tokens",
  );
  row(unknownId);
  const wellFormed = (s: unknown) => typeof s === "string" && s !== "" && decoder.decode(encoder.encode(s)) === s;
  const seen = new Set<string>();
  let least = Infinity;
  for (const p of pieces) {
    if (!wellFormed(p.piece)) refuse("a piece is empty or not well-formed text");
    if (seen.has(p.piece)) refuse("two pieces have one text");
    seen.add(p.piece);
    if (!Number.isFinite(p.score)) refuse("a score is not a finite number");
    least = Math.min(least, p.score);
  }
  for (const a of added) {
    if (!wellFormed(a.content) || typeof a.lstrip !== "boolean" || typeof a.rstrip !== "boolean") {
      refuse("an added token is not text and two booleans");
    }
    // A reader refuses one: it would not find it where `tokenizers` does.
    // Rust's whitespace, as the reader's check is, not ECMAScript's (U+0085, U+FEFF).
    if (isWhitespace(a.content.codePointAt(0)!)) refuse("an added token starts with whitespace");
  }
  if (new Set(added.map((a) => a.content)).size !== added.length) refuse("two added tokens have one text");

  const payload = (n: number): Uint8Array => {
    const bytes = new Uint8Array(vectorBytes(dims, quantization));
    const view = new DataView(bytes.buffer);
    view.setUint32(0, n, true);
    const row = Array.from({ length: dims }, (_, d) => vectors[n * width + d]!);
    // Checked as stored, in float32, as the reader checks them: a number
    // past float32's range is infinite there.
    if (quantization === "f32") {
      const stored = row.map(Math.fround);
      if (!stored.every(Number.isFinite)) refuse("a vector holds a number that is not finite in float32");
      stored.forEach((v, d) => view.setFloat32(4 + 4 * d, v, true));
    } else {
      if (!row.every(Number.isFinite)) refuse("a vector holds a number that is not finite");
      const most = Math.max(...row.map(Math.abs));
      // An all-zero row gets scale 1; the reader takes a zero scale too, but
      // one that rounds to zero in float32 would make a row that is not
      // zero read as zero. The reader multiplies in float32 too: 127 times a
      // finite scale can still be past its range.
      const scale = most === 0 ? 1 : Math.fround(most / 127);
      if (!(scale !== 0 && Number.isFinite(Math.fround(127 * scale)))) refuse("a vector's int8 scale is zero or not finite in float32");
      view.setFloat32(4, scale, true);
      // Clamped: a scale rounded down in float32, a subnormal one most,
      // would put the largest past 127, and setInt8 would wrap it.
      row.forEach((v, d) => view.setInt8(8 + d, Math.max(-127, Math.min(127, Math.round(v / scale)))));
    }
    return bytes;
  };

  // Pieces in the order of their bytes, each one document.
  const sorted = pieces.map((p) => ({ p, bytes: encoder.encode(p.piece) })).sort((a, b) => compareBytes(a.bytes, b.bytes));
  const builder = new MokujiBuilder({ docsPerPayloadBlock });
  let maxLength = 1;
  for (const { p, bytes } of sorted) {
    maxLength = Math.max(maxLength, [...p.piece].length);
    builder.addPosting(bytes, builder.addDocument(payload(p.id)));
  }
  if (maxLength > MAX_LENGTH) refuse(`a piece is longer than ${MAX_LENGTH} code points`);
  // The unknown piece, the added tokens, the scores, then the header. The
  // scores are one document, read with the header, so that a split reads
  // the vectors of only the pieces it chooses, not of every one it weighs.
  const unknownScore = least - 10;
  const unknownDoc = builder.addDocument(payload(unknownId));
  const addedDocs = added.map((a) => builder.addDocument(payload(a.id)));
  const scores = new Uint8Array(8 * sorted.length);
  const scoreView = new DataView(scores.buffer);
  sorted.forEach(({ p }, i) => scoreView.setFloat64(8 * i, p.score, true));
  builder.addDocument(scores);
  builder.addDocument(
    JSON.stringify({
      normalizers,
      metaspace: { replacement: metaspace.replacement, prepend: metaspace.prepend },
      unknown: {
        document: unknownDoc,
        score: unknownScore,
        // A piece with the unknown piece's ID, as `<unk>`, is unknown too.
        piece: ((i) => (i === -1 ? null : i))(sorted.findIndex(({ p }) => p.id === unknownId)),
      },
      added: added.map((a, i) => ({ content: a.content, document: addedDocs[i], lstrip: a.lstrip, rstrip: a.rstrip })),
    }),
  );

  const metadata = input.metadata;
  return builder.finish(
    encodeMetadata({
      ...metadata,
      // The caller's own first, so that they cannot misstate the block size.
      generatorParams: { ...(metadata.generatorParams ?? {}), ...writeParams({ docsPerPayloadBlock }) },
      tokenizerId: "identity",
      profile: {
        id: PROFILE,
        params: { pieces: pieces.length, others: 1 + added.length, dims, "max-length": maxLength, quantization },
      },
    }),
  );
}
