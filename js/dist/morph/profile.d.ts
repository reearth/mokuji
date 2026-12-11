import type { MokujiIndex } from "../mokuji.js";
/** The dictionary's profile. A candidate, not yet registered. */
export declare const PROFILE = "morph-dict";
/** The connection matrix's profile, in a file of its own. A candidate. */
export declare const MATRIX_PROFILE = "morph-matrix";
/** A morph-dict file's parameters, as PROFILES.md names them. */
export interface DictionaryParams {
    /** How many surface documents there are; the header follows them. */
    surfaces: number;
    /** The most code points in a term. */
    maxLength: number;
    /** The most code points in a grouped unknown word past its first. */
    maxGroup: number;
}
/** A morph-matrix file's parameters. */
export interface MatrixParams {
    /** How many left context IDs there are: a row's length. */
    leftSize: number;
    /** How many right context IDs there are: the rows. */
    rightSize: number;
    /** How many columns a tile holds: left-size where a row is one tile. */
    columns: number;
    /** How many tiles a row is cut into: ⌈left-size / columns⌉. */
    tilesPerRow: number;
}
/** A file this engine cannot read, or a payload not in the profile's form. */
export declare class MorphError extends Error {
    constructor(message: string);
}
/** The most character categories a header may have (PROFILES.md): a
 * character's categories are a bit each, and MeCab's tables have about a
 * dozen. The writer refuses more, as the reader does. */
export declare const MAX_CATEGORIES = 1024;
/** The parameters of a file that follows morph-dict, or a MorphError saying
 * why it cannot be read: another profile, parameters missing or out of
 * range, or a document count other than `surfaces + 1`. Parameters the
 * profile does not name are ignored. */
export declare function paramsOf(index: MokujiIndex): DictionaryParams;
/** The parameters of a file that follows morph-matrix, as `paramsOf` checks
 * a dictionary's: one document a tile, `columns` defaulting to left-size. */
export declare function matrixParamsOf(index: MokujiIndex): MatrixParams;
