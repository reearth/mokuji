import type { Metadata } from "../writer.js";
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
    metaspace: {
        replacement: string;
        prepend: Prepend;
    };
    /** Documents per payload block. 1: a text reads a few vectors, scattered
     * over the file, and a block of more would read its neighbours with each. */
    docsPerPayloadBlock?: number;
    /** The rest of the metadata. The tokenizer is `identity` and the profile
     * `x-static-embedding`, the static-embedding candidate's private
     * identifier. */
    metadata: Omit<Metadata, "tokenizerId" | "profile">;
}
/** A static-embedding file holding `input`'s pieces and vectors. */
export declare function writeEmbedding(input: EmbeddingInput): Promise<Uint8Array>;
