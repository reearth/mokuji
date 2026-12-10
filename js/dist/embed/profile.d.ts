import type { MokujiIndex } from "../mokuji.js";
/** The profile's identifier. A candidate, not yet registered. */
export declare const PROFILE = "static-embedding";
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
/** `bytes` as base64, as the payload holds them. */
export declare function toBase64(bytes: Uint8Array): string;
/** A vector's payload decoded, or an EmbedError for one not in the
 * profile's form. */
export declare function decodePiece(payload: string, dims: number, quantization: Quantization): Piece;
/** The scores' payload decoded: a float64 for each piece, in document
 * order; or an EmbedError for one not in the profile's form. */
export declare function decodeScores(payload: string, pieces: number): Float64Array;
