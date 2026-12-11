import { MokujiIndex } from "../mokuji.js";
import type { OpenOptions } from "../mokuji.js";
import type { EmbeddingParams } from "./profile.js";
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
export declare class StaticEmbedding {
    readonly index: MokujiIndex;
    readonly params: EmbeddingParams;
    private header;
    /** Substrings looked up: the piece's document, or null for one that is no piece. */
    private substrings;
    /** Vectors read, by document. */
    private documents;
    /** The embedding in `source`, a static-embedding file. Reads the header
     * and the scores. With `residentDictionary`, a text's lookups read
     * nothing; with `residentPayloadOffsets`, in a file whose offsets are in
     * chunks, its vectors cost no read for the chunks (`OpenOptions`). */
    static open(source: Parameters<typeof MokujiIndex.open>[0], options?: OpenOptions): Promise<StaticEmbedding>;
    /** An embedding over a file already open; an EmbedError if it does not
     * follow the profile. Its header is read by `open`, or on the first text. */
    constructor(index: MokujiIndex);
    /** The header, read once however many texts ask for it at once. */
    private readHeader;
    private fetchHeader;
    /** Reads, in one round, the vectors not yet read among `docs`. */
    private load;
    /** `substrings` and their pieces' documents, or null for none: those not
     * yet looked up, in one round. The answer is the caller's own, so that a
     * text embedded meanwhile, which may clear what is kept, cannot take from
     * it. */
    private lookUp;
    /** The text cut at the added tokens: text to split, and added tokens. */
    private cut;
    /** The words of a text between added tokens: normalized, spaces made the
     * replacement, one put in front, and cut before each. */
    private words;
    /** The pieces of `text` by their documents, their vectors read. */
    private nodes;
    /** A word's highest-scoring path, as `tokenizers`' Unigram model finds
     * it: from each character's start, in order, each piece starting there,
     * shortest first, reaching where it ends if nothing has or it scores more,
     * strictly; an unknown node where no piece of one character starts. */
    private split;
    /** The pieces of `text`, in order, as the tokenizer gives them with no
     * special tokens added. */
    tokenize(text: string): Promise<Token[]>;
    /** The vector of `text`: the mean of its pieces' vectors, or zeros for a
     * text of none. */
    embed(text: string): Promise<Float32Array>;
}
