import { MokujiIndex } from "../mokuji.js";
import type { OpenOptions } from "../mokuji.js";
import type { GridParams } from "./profile.js";
/** A tile, decoded. */
export interface Tile {
    /** The grid column and row of its south-west point. */
    x0: number;
    y0: number;
    /** Its points a side, the overlap included: one fewer, or more, at the
     * grid's east and north edges. */
    width: number;
    height: number;
    /** Its stored integers, `width` by `height`, row by row from the
     * south-west, `nodata` where a point has no value; null for a tile with
     * no value at all, which the file stores as nothing. */
    values: Int32Array | null;
}
/** How many tiles a grid keeps decoded between values, the least recently
 * used dropped first. Bounded, so that a page asking for points across the
 * whole Earth does not come to hold the whole grid: a tile of 128 points a
 * side, as EGM2008's, is 67 KB as int32, and 64 of them 4.3 MB. */
export declare const TILES_KEPT = 64;
export declare class GridTiles {
    readonly index: MokujiIndex;
    readonly params: GridParams;
    /** Columns and rows of tiles. */
    readonly across: number;
    readonly down: number;
    /** Tiles read, by document, oldest use first: a promise, so that values
     * asked for at once read a tile once. */
    private tiles;
    /** The grid in `source`, a grid-tiles file. Reads only what opening any
     * file reads. With `residentPayloadOffsets`, in a file whose offsets are
     * in chunks, a value costs no read for the chunks (`OpenOptions`). */
    static open(source: Parameters<typeof MokujiIndex.open>[0], options?: OpenOptions): Promise<GridTiles>;
    /** A grid over a file already open; a GridError if it does not follow the
     * profile. */
    constructor(index: MokujiIndex);
    /** The value at a point, in metres: interpolated bilinearly from the four
     * grid points around it, as japan-geoid-go's GetHeight does, so that the
     * same grid gives the same number, not merely a close one; a point on the
     * east or north edge, but for rounding, as on it (`ontoEdge`). NaN off the
     * grid, or where any point it needs has no value. Where the grid wraps,
     * any longitude is taken round to the grid's. One read, for a tile not
     * held already. */
    value(lng: number, lat: number): Promise<number>;
    /** The stored integer at grid point (column `ix`, row `iy`), counted from
     * the south-west; null for a point with no value, or off the grid. Where
     * the grid wraps, any column is taken round to the grid's. One read, for
     * a tile not held already. */
    at(ix: number, iy: number): Promise<number | null>;
    /** Tile (row `r`, column `c`) of tiles, read by its document ID and
     * decoded; held, up to `TILES_KEPT`, once read. */
    tile(r: number, c: number): Promise<Tile>;
    /** Drops every tile held, so that the next value reads its tile again, as
     * a page asking for one point alone would. */
    clearTiles(): void;
    private readTile;
    /** A stored value in metres: over a power of ten, as japan-geoid-go
     * divides, or an offset plus a factor times it, as GeographicLib reads its
     * PGM; NaN for no value. */
    private metres;
}
