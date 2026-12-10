// The static-embedding profile (PROFILES.md, Candidates): its parameters, as
// a reader checks them before reading anything else, and the layout of the
// payloads.

import type { MokujiIndex } from "../mokuji.js";

/** The profile's identifier. A candidate, not yet registered. */
export const PROFILE = "static-embedding";

/** The most code points a piece may have: SentencePiece's own default is 16. */
export const MAX_LENGTH = 64;

/** How a vector is stored. */
export type Quantization = "f32" | "int8";

/** A static-embedding file's parameters, as PROFILES.md names them. */
export interface EmbeddingParams {
  /** How many piece documents there are, in term order. */
  pieces: number;
  /** How many documents follow them before the scores: the unknown
   * piece's and the added tokens'. */
  others: number;
  /** The dimensions of a vector. */
  dims: number;
  /** The most code points in a piece. */
  maxLength: number;
  quantization: Quantization;
}

/** A file this engine cannot read, or a payload not in the profile's form. */
export class EmbedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbedError";
  }
}

const uint = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// The tokenizer and the payload codec the profile names are not checked
// here, as routing's are not: a payload not in the profile's form is refused
// when it is read, and a term is only ever looked up exactly.
/** The parameters of a file that follows static-embedding, or an EmbedError
 * saying why it cannot be read: another profile, parameters missing or out
 * of range, or a document count other than `pieces + others + 2`.
 * Parameters the profile does not name are ignored. */
export function paramsOf(index: MokujiIndex): EmbeddingParams {
  if (index.profile?.id !== PROFILE) {
    throw new EmbedError(`the file follows ${index.profile ? `the profile ${index.profile.id}` : "no profile"}, not ${PROFILE}`);
  }
  const p = index.profile.params;
  const read = (key: string, least: number): number => {
    const value = p[key];
    if (!uint(value) || value < least) throw new EmbedError(`the file's ${PROFILE} parameters are not usable: ${key}`);
    return value;
  };
  const quantization = p["quantization"];
  if (quantization !== "f32" && quantization !== "int8") throw new EmbedError(`the file's ${PROFILE} parameters are not usable: quantization`);
  const params = {
    pieces: read("pieces", 1),
    others: read("others", 1),
    dims: read("dims", 1),
    maxLength: read("max-length", 1),
    quantization: quantization as Quantization,
  };
  // A text looks up its length times this many substrings: bounded, so that
  // a file cannot make a long text cost more than that.
  if (params.maxLength > MAX_LENGTH) throw new EmbedError(`the file's ${PROFILE} parameters are not usable: max-length`);
  if (index.numDocs !== params.pieces + params.others + 2) {
    throw new EmbedError(`the file has ${index.numDocs} documents, not pieces + others + 2`);
  }
  return params;
}

/** The bytes of a vector's payload: ID, then vector. */
export function vectorBytes(dims: number, quantization: Quantization): number {
  return 4 + (quantization === "f32" ? 4 * dims : 4 + dims);
}

/** A vector's payload, decoded: its ID in the vocabulary and the vector. */
export interface Piece {
  id: number;
  vector: Float32Array;
}

/** `bytes` as base64, as the payload holds them. */
export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Base64 decoded, or an EmbedError naming `what`. */
// The payload codec is not checked to be opaque: the library does not say
// which a file has. A payload of integers written out is refused here, as
// not base64 with padding, or by its length.
function fromBase64(payload: string, what: string): Uint8Array {
  // `atob` takes whitespace and missing padding; the profile does not.
  if (payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) throw new EmbedError(`${what} is not base64`);
  let bin: string;
  try {
    bin = atob(payload);
  } catch {
    throw new EmbedError(`${what} is not base64`);
  }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** A vector's payload decoded, or an EmbedError for one not in the
 * profile's form. */
export function decodePiece(payload: string, dims: number, quantization: Quantization): Piece {
  const bytes = fromBase64(payload, "a vector's payload");
  if (bytes.length !== vectorBytes(dims, quantization)) throw new EmbedError("a vector's payload is not the length the parameters give");
  const view = new DataView(bytes.buffer);
  const id = view.getUint32(0, true);
  const vector = new Float32Array(dims);
  if (quantization === "f32") {
    for (let d = 0; d < dims; d++) vector[d] = view.getFloat32(4 + 4 * d, true);
  } else {
    const scale = view.getFloat32(4, true);
    for (let d = 0; d < dims; d++) vector[d] = view.getInt8(8 + d) * scale;
  }
  if (!vector.every(Number.isFinite)) throw new EmbedError("a vector's payload holds a number that is not finite");
  return { id, vector };
}

/** The scores' payload decoded: a float64 for each piece, in document
 * order; or an EmbedError for one not in the profile's form. */
export function decodeScores(payload: string, pieces: number): Float64Array {
  const bytes = fromBase64(payload, "the scores");
  if (bytes.length !== 8 * pieces) throw new EmbedError("the scores are not a float64 for each piece");
  const view = new DataView(bytes.buffer);
  const scores = new Float64Array(pieces);
  for (let i = 0; i < pieces; i++) scores[i] = view.getFloat64(8 * i, true);
  if (!scores.every(Number.isFinite)) throw new EmbedError("the scores hold a number that is not finite");
  return scores;
}
