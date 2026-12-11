import type { Metadata } from "../writer.js";
/** A word of the dictionary, or an unknown-word entry of a category. */
export interface EntryInput {
    left: number;
    right: number;
    cost: number;
    /** Its part of speech, as the header's `pos` will hold it. */
    pos: string;
    /** Values the application adds after the profile's four: a base form, a reading. */
    extra?: (string | number)[];
}
export interface SurfaceEntryInput extends EntryInput {
    surface: string;
}
/** A character category, from `char.def`. */
export interface CategoryInput {
    name: string;
    /** Whether it makes unknown words even where a dictionary word starts. */
    invoke: boolean;
    /** Whether it makes one unknown word of a run of characters. */
    group: boolean;
    /** The lengths, from 1, it makes unknown words of; 0 for none. */
    length: number;
}
export interface MatrixInput {
    leftSize: number;
    rightSize: number;
    /** The connection costs, `rightSize` rows of `leftSize`: row `r`, column
     * `l` is the cost of a node of right ID `r` followed by one of left ID `l`. */
    matrix: ArrayLike<number>;
    /** How many columns a tile of a row holds, the last tile of a row the
     * rest. Left-size, a row a tile; less where a split reads a few columns of
     * many rows, and then with the left IDs numbered most used first
     * (`leftOrder`), so that those are in a row's first tiles. */
    columns?: number;
    /** Documents per payload block. 1, so that a tile read is that tile. */
    docsPerPayloadBlock?: number;
    /** The rest of the metadata. The tokenizer is `identity` and the profile
     * morph-matrix. */
    metadata: Omit<Metadata, "tokenizerId" | "profile">;
}
export interface DictionaryInput {
    /** The dictionary's words. A surface's entries keep the order given. */
    entries: SurfaceEntryInput[];
    /** The character categories, their names distinct, at most 1024; the
     * first is the default. */
    categories: CategoryInput[];
    /** A first code point, a last, both to U+FFFE, and the categories of the
     * characters in between, the first of them their own; a later range wins. */
    ranges: [number, number, number[]][];
    /** Each category's unknown-word entries, by its index, at least one each. */
    unknown: EntryInput[][];
    /** The most code points past the first in a grouped unknown word. 24, as
     * MeCab's. */
    maxGroup?: number;
    /** Documents per payload block. 64. */
    docsPerPayloadBlock?: number;
    /** The rest of the metadata. The tokenizer is `identity`, the profile
     * morph-dict, and the first source the matrix file, which this file is
     * bound to. */
    metadata: Omit<Metadata, "tokenizerId" | "profile">;
}
/** A numbering of the left IDs, most used first: `counts[l]` is how often
 * left ID `l` is wanted, as `MorphDictionary.connections` gives them over a
 * corpus, and the result's `i`-th is the ID that becomes `i`. 0, the start's
 * and the end's, stays 0; equal counts keep their order. The caller
 * renumbers the matrix's columns and every entry's left ID by it, for both
 * files. */
export declare function leftOrder(counts: ArrayLike<number>): number[];
/** A morph-matrix file holding `input`'s connection costs, a tile of a row a
 * document. */
export declare function writeMatrix(input: MatrixInput): Promise<Uint8Array>;
/** A morph-dict file holding `input`'s words, bound to `matrixFile`, the
 * morph-matrix file of the same dictionary, whose sizes its context IDs are
 * checked against. */
export declare function writeDictionary(input: DictionaryInput, matrixFile: Uint8Array): Promise<Uint8Array>;
