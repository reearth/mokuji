import { MokujiIndex } from "../mokuji.js";
import type { OpenOptions } from "../mokuji.js";
import type { DictionaryParams, MatrixParams } from "./profile.js";
/** A word of a split. */
export interface Morpheme {
    /** The word as the text has it. */
    surface: string;
    /** Where it starts and ends in the text, in code points. */
    start: number;
    end: number;
    /** Its part of speech, as the dictionary writes it. */
    pos: string;
    left: number;
    right: number;
    /** Its word cost. */
    cost: number;
    /** Whether it is an unknown word, made from its characters' category. */
    unknown: boolean;
    /** The application's values after the profile's four: for IPADIC as
     * demo/morph builds it, a base form and a reading. */
    extra: (string | number)[];
}
export declare class MorphDictionary {
    readonly index: MokujiIndex;
    readonly matrix: MokujiIndex;
    readonly params: DictionaryParams;
    readonly matrixParams: MatrixParams;
    private pos;
    private categories;
    private ranges;
    private unknown;
    private space;
    /** A code point's categories, as a bit for each, and its own. */
    private infoCache;
    /** Surfaces looked up: their entries, or null for a substring that is no word. */
    private surfaces;
    /** How many substrings `surfaces` holds before it starts again: a field,
     * not the constant itself, so that a test can make it small. */
    private surfacesKept;
    /** Tiles of the matrix read, by document. */
    private tiles;
    /** The dictionary in `dictionary`, a morph-dict file, with the connection
     * costs in `matrix`, the morph-matrix file it is bound to. Reads the header. */
    static open(dictionary: Parameters<typeof MokujiIndex.open>[0], matrix: Parameters<typeof MokujiIndex.open>[0], options?: OpenOptions): Promise<MorphDictionary>;
    /** A dictionary over files already open; a MorphError if either does not
     * follow its profile, or the dictionary is not bound to the matrix, whose
     * context IDs it would then be naming wrongly. Its header is read by
     * `open`, or on the first split. */
    constructor(index: MokujiIndex, matrix: MokujiIndex);
    private headerRead;
    private readHeader;
    /** An entry as the profile writes it, checked against the matrix. */
    private entry;
    /** A code point's categories: the last range holding it gives them. Past
     * U+FFFE, U+0000's: MeCab's table stops at U+FFFE, and it reads a
     * character past U+FFFF as U+0000. */
    private info;
    /** The entries of each of `substrings`, null for one that is no word:
     * those not yet looked up read in one round of lookups and one of
     * payloads. The split keeps what this returns, not the shared cache, which
     * another split may clear while this one waits on a read. */
    private lookUp;
    /** Reads, in one round, what the costs of `pairs` need: the left IDs each
     * right ID is followed by: the tiles of the matrix they are in. */
    private loadCosts;
    /** The cost of a word of right ID `right` followed by one of left ID
     * `left`, once `loadCosts` has read it. */
    private cost;
    /** The connections a split of `text` costs: for each right ID, the left IDs
     * that follow it somewhere in the lattice. Reads the words, as a split
     * does, but no cost; a writer counts these over a corpus to number the
     * left IDs most used first (`leftOrder`). */
    connections(text: string): Promise<Map<number, Set<number>>>;
    /** The words of `text`, in order: the lowest-cost split. */
    split(text: string): Promise<Morpheme[]>;
    /** The lattice of `text`, its words read: the nodes starting at each
     * position, the last position a node ends, and the connections between
     * them. */
    private lattice;
    /** The lowest-cost path through a lattice whose costs are read. */
    private search;
}
