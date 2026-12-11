// A value at a point over a grid-tiles file (PROFILES.md, Candidates), read a
// tile at a time.
//
// A point gives its tile by arithmetic, and the tile its document ID by
// arithmetic again, so a value reads the one payload by that ID and never the
// dictionary: one read, in a file whose payload offsets are resident, as
// they are in any grid of up to 8,192 tiles a writer's defaults leave them;
// one round more in a file whose offsets are in chunks, unless they are held
// (`residentPayloadOffsets`). Tiles overlap their neighbours by a row and a
// column, so the four points a value is interpolated from are in that one
// tile wherever the point falls.

import { MokujiError } from "../errors.js";
import { MokujiIndex } from "../mokuji.js";
import type { OpenOptions } from "../mokuji.js";
import { GridError, decodeTile, paramsOf, tilesAcross, tilesDown } from "./profile.js";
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
export const TILES_KEPT = 64;

/** A grid coordinate past the last column or row by no more than the
 * rounding of `(coord − min) × denom` can put it, taken back onto that
 * column or row: a point given as exactly the grid's east or north edge,
 * as `min + last / denom`, then has the value of the points on it, where
 * otherwise it would fall a hair off the grid and have none. Four ulps of
 * each term, a bound well above the rounding and far below a point's
 * spacing. */
function ontoEdge(g: number, last: number, coord: number, min: number, denom: number): number {
  const slack = 4 * Number.EPSILON * ((Math.abs(coord) + Math.abs(min)) * denom + last);
  return Number.isFinite(g) && g > last && g - last <= slack ? last : g;
}

/** Bilinear, as japan-geoid-go's math.go writes it, so the rounding agrees:
 * on a grid line, the points off it are not used, so that a value there
 * needs only the points on it. */
function bilinear(xf: number, yf: number, v00: number, v01: number, v10: number, v11: number): number {
  if (xf === 0 && yf === 0) return v00;
  if (xf === 0) return v00 * (1 - yf) + v10 * yf;
  if (yf === 0) return v00 * (1 - xf) + v01 * xf;
  return v00 * (1 - xf) * (1 - yf) + v01 * xf * (1 - yf) + v10 * (1 - xf) * yf + v11 * xf * yf;
}

export class GridTiles {
  readonly index: MokujiIndex;
  readonly params: GridParams;
  /** Columns and rows of tiles. */
  readonly across: number;
  readonly down: number;
  /** Tiles read, by document, oldest use first: a promise, so that values
   * asked for at once read a tile once. */
  private tiles = new Map<number, Promise<Tile>>();

  /** The grid in `source`, a grid-tiles file. Reads only what opening any
   * file reads. With `residentPayloadOffsets`, in a file whose offsets are
   * in chunks, a value costs no read for the chunks (`OpenOptions`). */
  static async open(source: Parameters<typeof MokujiIndex.open>[0], options: OpenOptions = {}): Promise<GridTiles> {
    return new GridTiles(await MokujiIndex.open(source, options));
  }

  /** A grid over a file already open; a GridError if it does not follow the
   * profile. */
  constructor(index: MokujiIndex) {
    this.params = paramsOf(index);
    this.index = index;
    this.across = tilesAcross(this.params);
    this.down = tilesDown(this.params);
  }

  /** The value at a point, in metres: interpolated bilinearly from the four
   * grid points around it, as japan-geoid-go's GetHeight does, so that the
   * same grid gives the same number, not merely a close one; a point on the
   * east or north edge, but for rounding, as on it (`ontoEdge`). NaN off the
   * grid, or where any point it needs has no value. Where the grid wraps,
   * any longitude is taken round to the grid's. One read, for a tile not
   * held already. */
  async value(lng: number, lat: number): Promise<number> {
    const { xMin, yMin, xDenom, yDenom, xNum, yNum, wrap, tile: T } = this.params;
    let gx = (lng - xMin) * xDenom;
    const gy = ontoEdge((lat - yMin) * yDenom, yNum - 1, lat, yMin, yDenom);
    if (wrap) gx = ((gx % xNum) + xNum) % xNum;
    else gx = ontoEdge(gx, xNum - 1, lng, xMin, xDenom);
    // Not `gx < 0`, so that NaN, and an infinity taken round, are off too.
    if (!(gx >= 0 && gy >= 0)) return NaN;
    const ix = Math.floor(gx);
    const iy = Math.floor(gy);
    if (ix >= xNum || iy >= yNum) return NaN;
    // The tile holding (ix, iy) holds the other three too, by its overlap:
    // column xNum, where the grid wraps, as the last tile's last column.
    const tile = await this.tile(Math.floor(iy / T), Math.floor(ix / T));
    const metres = (x: number, y: number) =>
      tile.values ? this.metres(tile.values[(y - tile.y0) * tile.width + (x - tile.x0)]!) : NaN;
    const right = wrap || ix < xNum - 1;
    const above = iy < yNum - 1;
    return bilinear(
      gx - ix,
      gy - iy,
      metres(ix, iy),
      right ? metres(ix + 1, iy) : NaN,
      above ? metres(ix, iy + 1) : NaN,
      right && above ? metres(ix + 1, iy + 1) : NaN,
    );
  }

  /** The stored integer at grid point (column `ix`, row `iy`), counted from
   * the south-west; null for a point with no value, or off the grid. Where
   * the grid wraps, any column is taken round to the grid's. One read, for
   * a tile not held already. */
  async at(ix: number, iy: number): Promise<number | null> {
    if (!Number.isSafeInteger(ix) || !Number.isSafeInteger(iy)) throw new GridError("a grid point is a column and a row, integers");
    const { xNum, yNum, wrap, tile: T, nodata } = this.params;
    const x = wrap ? ((ix % xNum) + xNum) % xNum : ix;
    if (x < 0 || x >= xNum || iy < 0 || iy >= yNum) return null;
    const tile = await this.tile(Math.floor(iy / T), Math.floor(x / T));
    const v = tile.values ? tile.values[(iy - tile.y0) * tile.width + (x - tile.x0)]! : nodata;
    return v === nodata ? null : v;
  }

  /** Tile (row `r`, column `c`) of tiles, read by its document ID and
   * decoded; held, up to `TILES_KEPT`, once read. */
  tile(r: number, c: number): Promise<Tile> {
    if (!(Number.isSafeInteger(r) && Number.isSafeInteger(c) && r >= 0 && r < this.down && c >= 0 && c < this.across)) {
      return Promise.reject(new GridError(`the grid has no tile r${r}c${c}`));
    }
    const doc = r * this.across + c;
    let held = this.tiles.get(doc);
    if (held) {
      // Most recently used last, so that the oldest is the first dropped.
      this.tiles.delete(doc);
    } else {
      held = this.readTile(r, c, doc);
      // A read that failed is tried again by the next value.
      held.catch(() => {
        if (this.tiles.get(doc) === held) this.tiles.delete(doc);
      });
      if (this.tiles.size >= TILES_KEPT) this.tiles.delete(this.tiles.keys().next().value!);
    }
    this.tiles.set(doc, held);
    return held;
  }

  /** Drops every tile held, so that the next value reads its tile again, as
   * a page asking for one point alone would. */
  clearTiles(): void {
    this.tiles.clear();
  }

  private async readTile(r: number, c: number, doc: number): Promise<Tile> {
    const { xNum, yNum, wrap, tile: T, nodata } = this.params;
    let bytes: Uint8Array;
    try {
      [bytes] = (await this.index.payloadBytes([doc])) as [Uint8Array];
    } catch (e) {
      // By its message, which the library's test of it pins: a read that
      // failed is the library's error still.
      if (e instanceof MokujiError && e.message === "the payload is not opaque bytes") {
        throw new GridError("the payload is integers, not the profile's bytes");
      }
      throw e;
    }
    const x0 = c * T;
    const y0 = r * T;
    // The overlap, past the last column of a grid that wraps, is column 0.
    const width = Math.min(T + 1, xNum + (wrap ? 1 : 0) - x0);
    const height = Math.min(T + 1, yNum - y0);
    // An empty payload is a tile with no value (PROFILES.md). One whose term
    // says it has a value is not caught here: that would cost a lookup in the
    // dictionary, which a value otherwise never reads.
    return { x0, y0, width, height, values: bytes.length ? decodeTile(bytes, width, height, nodata) : null };
  }

  /** A stored value in metres: over a power of ten, as japan-geoid-go
   * divides, or an offset plus a factor times it, as GeographicLib reads its
   * PGM; NaN for no value. */
  private metres(v: number): number {
    const p = this.params;
    if (v === p.nodata) return NaN;
    // Divided by a power of ten, as japan-geoid-go divides, where 10^-scale
    // is exact and its reciprocal is not; multiplied by one where the scale
    // is positive, for the same reason.
    if (p.scale !== undefined) return p.scale < 0 ? v / 10 ** -p.scale : v * 10 ** p.scale;
    return p.addOffset! + p.scaleFactor! * v;
  }
}
