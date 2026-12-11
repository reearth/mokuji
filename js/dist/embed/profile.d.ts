import type { MokujiIndex } from "../mokuji.js";
/** The identifier a file records: private, as a candidate's is until it is
 * registered (PROFILES.md, What is registered). */
export declare const PROFILE = "x-static-embedding";
/** The most code points a piece may have: SentencePiece's own default is 16. */
export declare const MAX_LENGTH = 64;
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
export declare class EmbedError extends Error {
    constructor(message: string);
}
/** The parameters of a file that follows static-embedding, or an EmbedError
 * saying why it cannot be read: another profile, parameters missing or out
 * of range, or a document count other than `pieces + others + 2`.
 * Parameters the profile does not name are ignored. */
export declare function paramsOf(index: MokujiIndex): EmbeddingParams;
/** The bytes of a vector's payload: ID, then vector. */
export declare function vectorBytes(dims: number, quantization: Quantization): number;
/** A vector's payload, decoded: its ID in the vocabulary and the vector. */
export interface Piece {
    id: number;
    vector: Float32Array;
}
/** A vector's payload decoded, or an EmbedError for one not in the
 * profile's form. The library reads it as bytes, and refuses a file whose
 * payload is integers. */
export declare function decodePiece(bytes: Uint8Array, dims: number, quantization: Quantization): Piece;
/** The scores' payload decoded: a float64 for each piece, in document
 * order; or an EmbedError for one not in the profile's form. */
export declare function decodeScores(bytes: Uint8Array, pieces: number): Float64Array;
/** Whitespace as Rust's `char::is_whitespace` has it, which `lstrip` and
 * `rstrip` take. */
export declare function isWhitespace(c: number): boolean;
