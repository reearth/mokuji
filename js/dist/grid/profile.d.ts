import type { MokujiIndex } from "../mokuji.js";
/** The identifier a file records: private, as a candidate's is until it is
 * registered (PROFILES.md, What is registered). */
export declare const PROFILE = "x-grid-tiles";
/** The one encoding inside a tile this engine reads and writes: each point
 * as the difference from left + up − upper-left, `nodata` off the tile, as
 * a zigzag varint. */
export declare const ENCODING = "planar-zigzag-varint";
/** A grid-tiles file's parameters, as PROFILES.md names them. */
export interface GridParams {
    /** The longitude, or x, of column 0. */
    xMin: number;
    /** The latitude, or y, of row 0, the southernmost. */
    yMin: number;
    /** Columns per degree, or per unit of x. */
    xDenom: number;
    /** Rows per degree, or per unit of y. */
    yDenom: number;
    /** How many columns the grid has. */
    xNum: number;
    /** How many rows the grid has. */
    yNum: number;
    /** Points a side of a tile, before the overlap. */
    tile: number;
    /** The rows and columns a tile shares with its neighbours: always 1 here. */
    overlap: 1;
    /** The stored integer for a point with no value. */
    nodata: number;
    encoding: typeof ENCODING;
    /** Whether the columns go round: the column after the last is the first. */
    wrap: boolean;
    /** The power of ten a stored value is in, as its exponent: metres are
     * `v / 10 ** -scale`, as japan-geoid-go divides. Given, or else
     * `scaleFactor` and `addOffset` are. */
    scale?: number;
    /** Metres are `addOffset + scaleFactor * v`, as GeographicLib reads its
     * PGM. */
    scaleFactor?: number;
    addOffset?: number;
}
/** A file this engine cannot read, a payload not in the profile's form, or a
 * grid it cannot write. */
export declare class GridError extends Error {
    constructor(message: string);
}
/** The largest power of ten, either way, a scale may give: 10^20 and 10^-20
 * are both written exactly as a JavaScript number's 10 ** 20. */
export declare const MAX_SCALE = 20;
export declare const isInt32: (v: unknown) => v is number;
/** Whether `xNum` columns `xDenom` a degree go once round the Earth, which
 * a grid that wraps must: to a part in a billion, which matters only where
 * x-denom is fractional, as 1/30 for a column every 30°, and not exact as a
 * float. */
export declare function goesRound(xNum: number, xDenom: number): boolean;
/** The parameters of a file that follows grid-tiles, or a GridError saying
 * why it cannot be read: another profile, an encoding or an overlap this
 * engine does not know, parameters missing or out of range, or a document
 * count other than a tile each. Parameters the profile does not name are
 * ignored. */
export declare function paramsOf(index: MokujiIndex): GridParams;
/** How many columns of tiles the grid is cut into. */
export declare function tilesAcross(params: Pick<GridParams, "xNum" | "tile">): number;
/** How many rows of tiles the grid is cut into. */
export declare function tilesDown(params: Pick<GridParams, "yNum" | "tile">): number;
/** A tile's points, as they are stored: `width` by `height`, row by row
 * from the south-west, `nodata` for a point with no value; each a 32-bit
 * integer, or a GridError. */
export declare function encodeTile(values: ArrayLike<number>, width: number, height: number, nodata: number): Uint8Array;
/** A tile's payload decoded, `width` by `height` points; or a GridError for
 * one not in the profile's form, a point that is not a 32-bit integer among
 * it. */
export declare function decodeTile(bytes: Uint8Array, width: number, height: number, nodata: number): Int32Array;
