import type { Metadata } from "../writer.js";
export interface GridInput {
    /** The grid's stored integers, row by row from the south, `xNum` a row;
     * `nodata` for a point with no value. Each fits in 32 bits, as tiles.py
     * holds them. */
    values: ArrayLike<number>;
    xNum: number;
    yNum: number;
    /** The longitude, or x, of column 0, and the latitude, or y, of row 0. */
    xMin: number;
    yMin: number;
    /** Columns and rows per degree, or per unit. */
    xDenom: number;
    yDenom: number;
    /** Points a side of a tile, before the overlap. 64, as tiles.py's. */
    tile?: number;
    /** Whether the columns go round, the column after the last being the
     * first: the last column of tiles then takes column 0 as its overlap. */
    wrap?: boolean;
    /** Metres as a power of ten, its exponent: -4 for a value in 0.1 mm. */
    scale?: number;
    /** Or metres as `addOffset + scaleFactor * v`. Text is written as given,
     * so that a publisher's own figures stay as it spells them, as tiles.py
     * keeps GeographicLib's header's; a number is written as Python writes a
     * float. */
    scaleFactor?: number | string;
    addOffset?: number | string;
    /** The stored integer for no value. 9990000, as japan-geoid-go's. */
    nodata?: number;
    /** The rest of the metadata. The tokenizer is `identity` and the profile
     * `x-grid-tiles`, the grid-tiles candidate's private identifier. */
    metadata: Omit<Metadata, "tokenizerId" | "profile">;
}
/** A float as Python's repr() writes it, which tiles.py records `x-min` and
 * `y-min` by: the shortest digits that read back as it, as JavaScript's own,
 * but `.0` on a whole number, and an exponent from 1e16 and below 1e-4,
 * written with a sign and two digits at least. */
export declare function pythonFloat(x: number): string;
/** A grid-tiles file holding `input`'s grid. */
export declare function writeGrid(input: GridInput): Promise<Uint8Array>;
