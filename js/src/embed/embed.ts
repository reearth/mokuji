// Turning a text into a vector over a static-embedding file (PROFILES.md,
// Candidates), as sentence-transformers' StaticEmbedding does with the same
// model: the text split into pieces as Hugging Face's `tokenizers` splits it
// with a Unigram model, and the mean of the pieces' vectors.
//
// Opening reads the header and every piece's score, at once. A text then
// reads in two rounds, each made at once: the term blocks of every substring
// of each word that could be a piece, none with a resident dictionary; then
// the vectors of the pieces the split chose, and no others. One round more
// in a text with unknown characters side by side, as two emoji, whose
// joined text is looked up; and one before the vectors in a file whose
// payload offsets are in chunks, as one of a document a block is, unless
// they are held (`residentPayloadOffsets`). Pieces read stay read, for the
// next text, and so do the substrings looked up, up to a bound.

import { MokujiError } from "../errors.js";
import { MokujiIndex } from "../mokuji.js";
import type { OpenOptions } from "../mokuji.js";
import { EmbedError, decodePiece, decodeScores, isWhitespace, paramsOf } from "./profile.js";
import type { EmbeddingParams, Piece } from "./profile.js";

/** A piece of a text, as the tokenizer gives it. */
export interface Token {
  /** The piece's text, as split: normalized, `▁` for a space. An added
   * token's is its content, without the whitespace it takes. */
  piece: string;
  /** Its ID in the model's vocabulary. */
  id: number;
  /** Whether its ID is the unknown piece's: characters no piece holds, the
   * unknown piece's own text, or an added token with its ID, as `<unk>`. */
  unknown: boolean;
}

interface Added {
  content: string;
  document: number;
  lstrip: boolean;
  rstrip: boolean;
}

interface Header {
  normalizers: string[];
  replacement: string;
  prepend: "always" | "first" | "never";
  unknownDocument: number;
  unknownScore: number;
  /** The document of the piece with the unknown piece's ID, as `<unk>`, or
   * -1: a split treats it as unknown. */
  unknownPiece: number;
  added: Added[];
  /** Each piece's score, by document. */
  scores: Float64Array;
}

/** A piece of a split, by the document holding its vector. */
interface Node {
  piece: string;
  doc: number;
  unknown: boolean;
  /** Whether it is more than one unknown node joined, which may be a piece. */
  joined: boolean;
}

/** How many substrings, pieces or not, an embedding keeps between texts. */
const SUBSTRINGS_KEPT = 200_000;

// Code points, not regular expressions, so that no line or paragraph
// separator can end up in the source as itself, where it would end a
// regular expression literal.


// Characters `tokenizers` 0.23's NFKC leaves as they are, its tables being
// older than Unicode 11.0, and Node 26's makes something else: every such
// code point, found by asking both of each alone. A sequence could differ
// where no character alone does (a combining mark the older tables do not
// know, which Node reorders and they leave), which this does not cover; a
// runtime with tables newer still may change more.
const NFKC_LEFT: readonly [number, number][] = [
  [0x558, 0x558], [0x58b, 0x58c], [0x209d, 0x209f], [0x32ff, 0x32ff], [0xa7f1, 0xa7f4], [0xab69, 0xab69],
  [0x10781, 0x10785], [0x10787, 0x107b0], [0x107b2, 0x107bf], [0x1b123, 0x1b126], [0x1ccd6, 0x1ccf9],
  [0x1d6a6, 0x1d6a6], [0x1df95, 0x1df95], [0x1dfcd, 0x1dfff], [0x1e030, 0x1e06d], [0x1f16c, 0x1f16c],
  [0x1fbf0, 0x1fbf9],
];

/** NFKC as `tokenizers` has it: the text around the characters it leaves,
 * normalized, and those as they are. */
function nfkc(text: string): string {
  let out = "";
  let run = "";
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (NFKC_LEFT.some(([lo, hi]) => c >= lo && c <= hi)) {
      out += run.normalize("NFKC") + ch;
      run = "";
    } else {
      run += ch;
    }
  }
  return out + run.normalize("NFKC");
}

/** Whether `text` holds no lone surrogate. */
function wellFormedText(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    const pair = c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00;
    if (pair) i++;
    else if ((c & 0xf800) === 0xd800) return false;
  }
  return true;
}

/** The NMT normalizer: control characters removed, and some made a space. */
function nmt(text: string): string {
  let out = "";
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if ((c >= 0x01 && c <= 0x08) || c === 0x0b || (c >= 0x0e && c <= 0x1f) || c === 0x7f || c === 0x8f || c === 0x9f) continue;
    const space =
      c === 0x09 ||
      c === 0x0a ||
      c === 0x0c ||
      c === 0x0d ||
      c === 0x1680 ||
      (c >= 0x200b && c <= 0x200f) ||
      c === 0x2028 ||
      c === 0x2029 ||
      c === 0x2581 ||
      c === 0xfeff ||
      c === 0xfffd;
    out += space ? " " : ch;
  }
  return out;
}

export class StaticEmbedding {
  readonly index: MokujiIndex;
  readonly params: EmbeddingParams;
  private header: Promise<Header> | null = null;
  /** Substrings looked up: the piece's document, or null for one that is no piece. */
  private substrings = new Map<string, number | null>();
  /** Vectors read, by document. */
  private documents = new Map<number, Piece>();

  /** The embedding in `source`, a static-embedding file. Reads the header
   * and the scores. With `residentDictionary`, a text's lookups read
   * nothing; with `residentPayloadOffsets`, in a file whose offsets are in
   * chunks, its vectors cost no read for the chunks (`OpenOptions`). */
  static async open(source: Parameters<typeof MokujiIndex.open>[0], options: OpenOptions = {}): Promise<StaticEmbedding> {
    const embedding = new StaticEmbedding(await MokujiIndex.open(source, options));
    await embedding.readHeader();
    return embedding;
  }

  /** An embedding over a file already open; an EmbedError if it does not
   * follow the profile. Its header is read by `open`, or on the first text. */
  constructor(index: MokujiIndex) {
    this.params = paramsOf(index);
    this.index = index;
  }

  /** The header, read once however many texts ask for it at once. */
  private readHeader(): Promise<Header> {
    if (!this.header) {
      const read = this.fetchHeader();
      // A read that failed is tried again by the next text (and a retry
      // already begun is not undone by this read's failure).
      read.catch(() => {
        if (this.header === read) this.header = null;
      });
      this.header = read;
    }
    return this.header;
  }

  private async fetchHeader(): Promise<Header> {
    const { pieces, others } = this.params;
    // As bytes: the library refuses a file whose payload is not opaque, and
    // its refusal is this engine's, as any other file it cannot read. The
    // header is read before any vector, so the vectors' reads need not.
    let scoresPayload: Uint8Array | undefined;
    let headerBytes: Uint8Array | undefined;
    try {
      [scoresPayload, headerBytes] = await this.index.payloadBytes([pieces + others, pieces + others + 1]);
    } catch (e) {
      // By its message, which the library's test of it pins: a read that
      // failed is the library's error still.
      if (e instanceof MokujiError && e.message === "the payload is not opaque bytes") {
        throw new EmbedError("the payload is integers, not the profile's bytes");
      }
      throw e;
    }
    let text: string | undefined;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(headerBytes);
    } catch {
      text = undefined;
    }
    const refuse = (what: string): never => {
      throw new EmbedError(`the header is not in the profile's form: ${what}`);
    };
    let h: any;
    try {
      h = JSON.parse(text!);
    } catch {
      refuse("not JSON");
    }
    const isOther = (d: unknown) => Number.isSafeInteger(d) && (d as number) >= pieces && (d as number) < pieces + others;
    if (!Array.isArray(h?.normalizers) || !h.normalizers.every((n: unknown) => n === "nmt" || n === "nfkc" || n === "lowercase")) {
      refuse("normalizers");
    }
    const m = h.metaspace;
    if (typeof m?.replacement !== "string" || [...m.replacement].length !== 1 || !["always", "first", "never"].includes(m.prepend)) {
      refuse("metaspace");
    }
    const u = h.unknown;
    // That `piece` holds the unknown piece's ID is not checked: it would cost
    // a read at opening, and a file that says otherwise makes its own
    // splits inconsistent, not unsafe.
    const piece = u?.piece;
    if (!isOther(u?.document) || !Number.isFinite(u?.score) || !(piece === null || (Number.isSafeInteger(piece) && piece >= 0 && piece < pieces))) {
      refuse("unknown");
    }
    // The others are the unknown piece's document and the added tokens', each
    // one of them.
    if (!Array.isArray(h.added) || h.added.length + 1 !== others) refuse("added");
    for (const a of h.added) {
      if (
        typeof a?.content !== "string" ||
        a.content === "" ||
        !wellFormedText(a.content) ||
        // A token that starts with whitespace is found by `tokenizers` inside
        // whitespace another token took, which `cut` does not do.
        isWhitespace(a.content.charCodeAt(0)) ||
        !isOther(a.document) ||
        typeof a.lstrip !== "boolean" ||
        typeof a.rstrip !== "boolean"
      ) {
        refuse("an added token");
      }
    }
    if (new Set([u.document, ...h.added.map((a: Added) => a.document)]).size !== others) refuse("two of the others share a document");
    return {
      normalizers: h.normalizers,
      replacement: m.replacement,
      prepend: m.prepend,
      unknownDocument: u.document,
      unknownScore: u.score,
      unknownPiece: piece ?? -1,
      added: h.added,
      scores: decodeScores(scoresPayload!, pieces),
    };
  }

  /** Reads, in one round, the vectors not yet read among `docs`. */
  private async load(docs: Iterable<number>): Promise<void> {
    const want = [...new Set(docs)].filter((d) => !this.documents.has(d)).sort((a, b) => a - b);
    if (!want.length) return;
    const payloads = await this.index.payloadBytes(want);
    const { dims, quantization } = this.params;
    want.forEach((d, i) => this.documents.set(d, decodePiece(payloads[i]!, dims, quantization)));
  }

  /** `substrings` and their pieces' documents, or null for none: those not
   * yet looked up, in one round. The answer is the caller's own, so that a
   * text embedded meanwhile, which may clear what is kept, cannot take from
   * it. */
  private async lookUp(substrings: string[]): Promise<Map<string, number | null>> {
    const out = new Map<string, number | null>();
    const want: string[] = [];
    for (const s of substrings) {
      if (out.has(s)) continue;
      const kept = this.substrings.get(s);
      out.set(s, kept === undefined ? null : kept);
      if (kept === undefined) want.push(s);
    }
    if (!want.length) return out;
    const found = await this.index.exactMany(want);
    // Kept up to the bound: cleared first if these would pass it, and not
    // kept at all if they alone would.
    const keep = want.length <= SUBSTRINGS_KEPT;
    if (keep && this.substrings.size + want.length > SUBSTRINGS_KEPT) this.substrings.clear();
    want.forEach((s, i) => {
      const e = found[i];
      // A piece's document is its term's, its one posting implied (PROFILES.md).
      if (e && (e.inline || e.postingsLength !== 0 || e.docFreq !== 1 || e.termId >= this.params.pieces)) {
        throw new EmbedError("a piece's term does not name its own document");
      }
      const d = e ? e.termId : null;
      if (keep) this.substrings.set(s, d);
      out.set(s, d);
    });
    return out;
  }

  /** The text cut at the added tokens: text to split, and added tokens. */
  private cut(text: string, added: Added[]): ({ text: string; opens: boolean } | Added)[] {
    const out: ({ text: string; opens: boolean } | Added)[] = [];
    let from = 0;
    let at = 0;
    while (at < text.length) {
      // The longest added token that starts here.
      let match: Added | null = null;
      for (const a of added) {
        if (text.startsWith(a.content, at) && (!match || a.content.length > match.content.length)) match = a;
      }
      if (!match) {
        at += text.codePointAt(at)! > 0xffff ? 2 : 1;
        continue;
      }
      let start = at;
      let end = at + match.content.length;
      // Every whitespace character is one UTF-16 unit.
      if (match.lstrip) while (start > from && isWhitespace(text.charCodeAt(start - 1))) start--;
      if (match.rstrip) while (end < text.length && isWhitespace(text.charCodeAt(end))) end++;
      if (start > from) out.push({ text: text.slice(from, start), opens: from === 0 });
      out.push(match);
      // `tokenizers` looks for the next from the token's end, before the
      // whitespace it took; the two differ only for a token that begins
      // with whitespace, which the header refuses.
      from = at = end;
    }
    if (from < text.length) out.push({ text: text.slice(from), opens: from === 0 });
    return out;
  }

  /** The words of a text between added tokens: normalized, spaces made the
   * replacement, one put in front, and cut before each. */
  private words(text: string, opens: boolean, h: Header): string[] {
    for (const n of h.normalizers) {
      if (n === "nmt") text = nmt(text);
      else if (n === "nfkc") text = nfkc(text);
      // A character at a time, as Rust's `char::to_lowercase`: a whole
      // string's would end a Greek word in ς, which `tokenizers` does not.
      else text = Array.from(text, (c) => c.toLowerCase()).join("");
    }
    if (text === "") return [];
    const r = h.replacement;
    text = text.replaceAll(" ", r);
    const prepend = h.prepend === "always" || (h.prepend === "first" && opens);
    if (prepend && !text.startsWith(r)) text = r + text;
    const words: string[] = [];
    let start = 0;
    for (let i = text.indexOf(r, 1); i !== -1; i = text.indexOf(r, i + r.length)) {
      words.push(text.slice(start, i));
      start = i;
    }
    words.push(text.slice(start));
    return words;
  }

  /** The pieces of `text` by their documents, their vectors read. */
  private async nodes(text: string, withUnknown = false): Promise<Node[]> {
    // `tokenizers` takes only well-formed text; a lone surrogate would be
    // looked up as U+FFFD.
    if (!wellFormedText(text)) throw new EmbedError("the text holds a lone surrogate");
    const h = await this.readHeader();
    const parts = this.cut(text, h.added);
    const words = parts.map((p) => ("text" in p ? this.words(p.text, p.opens, h) : null));

    // Every substring a piece could be, of every word: more than the paths
    // will use, but known before any is chosen, so that they are looked up
    // in one round.
    const { maxLength } = this.params;
    const subs: string[] = [];
    for (const list of words) {
      for (const w of list ?? []) {
        const chars = [...w];
        for (let i = 0; i < chars.length; i++) {
          let s = "";
          for (let n = 1; n <= maxLength && i + n <= chars.length; n++) subs.push((s += chars[i + n - 1]));
        }
      }
    }
    const found = await this.lookUp(subs);

    const nodes: Node[] = [];
    parts.forEach((p, k) => {
      if (!("text" in p)) nodes.push({ piece: p.content, doc: p.document, unknown: false, joined: false });
      else for (const w of words[k]!) nodes.push(...this.split(w, h, found));
    });
    // Unknown nodes side by side are one piece, looked up as `tokenizers`
    // looks it up: a round more wherever they are, as two emoji in a row.
    // With scores below zero it is all but never a piece, which would have
    // beaten them in the split.
    // One longer than any piece is not looked up.
    const joined = nodes.filter((t) => t.joined && [...t.piece].length <= this.params.maxLength);
    if (joined.length) {
      const pieces = await this.lookUp(joined.map((t) => t.piece));
      for (const t of joined) {
        const d = pieces.get(t.piece);
        if (d != null) Object.assign(t, { doc: d, unknown: d === h.unknownPiece });
      }
    }
    await this.load([...nodes.map((t) => t.doc), ...(withUnknown ? [h.unknownDocument] : [])]);
    return nodes;
  }

  /** A word's highest-scoring path, as `tokenizers`' Unigram model finds
   * it: from each character's start, in order, each piece starting there,
   * shortest first, reaching where it ends if nothing has or it scores more,
   * strictly; an unknown node where no piece of one character starts. */
  private split(word: string, h: Header, found: Map<string, number | null>): Node[] {
    const chars = [...word];
    const n = chars.length;
    // `doc` -1 is an unknown character.
    const best: { score: number; from: number; doc: number }[] = Array.from({ length: n + 1 }, () => ({ score: 0, from: -1, doc: -1 }));
    for (let i = 0; i < n; i++) {
      const here = best[i]!.score;
      let single = false;
      let s = "";
      for (let len = 1; len <= this.params.maxLength && i + len <= n; len++) {
        s += chars[i + len - 1];
        const d = found.get(s);
        if (d == null) continue;
        const score = h.scores[d]! + here;
        const to = best[i + len]!;
        if (to.from === -1 || score > to.score) Object.assign(to, { score, from: i, doc: d });
        if (len === 1) single = true;
      }
      if (!single) {
        const score = h.unknownScore + here;
        const to = best[i + 1]!;
        if (to.from === -1 || score > to.score) Object.assign(to, { score, from: i, doc: -1 });
      }
    }
    // Read back from the end. A node is unknown by its ID, as in
    // `tokenizers`: an unknown character's, or the unknown piece's own, as
    // `<unk>` where the normalizers make it; side by side, they are one.
    const out: Node[] = [];
    for (let end = n; end > 0; ) {
      const { from, doc } = best[end]!;
      const piece = chars.slice(from, end).join("");
      const unknown = doc === -1 || doc === h.unknownPiece;
      const last = out[out.length - 1];
      if (unknown && last?.unknown) {
        Object.assign(last, { piece: piece + last.piece, doc: h.unknownDocument, joined: true });
      } else {
        out.push({ piece, doc: doc === -1 ? h.unknownDocument : doc, unknown, joined: false });
      }
      end = from;
    }
    return out.reverse();
  }

  /** The pieces of `text`, in order, as the tokenizer gives them with no
   * special tokens added. */
  async tokenize(text: string): Promise<Token[]> {
    // Unknown by ID, an added `<unk>` too: its document is its own. The
    // unknown piece's is read with the vectors.
    const nodes = await this.nodes(text, true);
    const h = await this.readHeader();
    const unknownId = this.documents.get(h.unknownDocument)!.id;
    return nodes.map(({ piece, doc }) => {
      const id = this.documents.get(doc)!.id;
      return { piece, id, unknown: id === unknownId };
    });
  }

  /** The vector of `text`: the mean of its pieces' vectors, or zeros for a
   * text of none. */
  async embed(text: string): Promise<Float32Array> {
    const nodes = await this.nodes(text);
    const { dims } = this.params;
    const sum = new Float64Array(dims);
    for (const t of nodes) {
      const v = this.documents.get(t.doc)!.vector;
      for (let d = 0; d < dims; d++) sum[d]! += v[d]!;
    }
    const out = new Float32Array(dims);
    if (nodes.length) for (let d = 0; d < dims; d++) out[d] = sum[d]! / nodes.length;
    return out;
  }
}
