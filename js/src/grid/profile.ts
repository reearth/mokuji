// The grid-tiles profile candidate (PROFILES.md, Candidates): its
// parameters, as a reader checks them before reading anything else, and the
// encoding of a tile's payload.

import type { MokujiIndex } from "../mokuji.js";

/** The identifier a file records: private, as a candidate's is until it is
 * registered (PROFILES.md, What is registered). */
export const PROFILE = "x-grid-tiles";

/** The one encoding inside a tile this engine reads and writes: each point
 * as the difference from left + up − upper-left, `nodata` off the tile, as
 * a zigzag varint. */
export const ENCODING = "planar-zigzag-varint";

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
export class GridError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GridError";
  }
}

// A decimal number as text, the way Python's str() of an int or a float
// writes one, which is how demo/grid/tiles.py records every parameter: no
// hexadecimal, no blank, no "Infinity", none of what Number() would also take.
const DECIMAL = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;

/** The largest power of ten, either way, a scale may give: 10^20 and 10^-20
 * are both written exactly as a JavaScript number's 10 ** 20. */
export const MAX_SCALE = 20;

// A stored integer, a no-data value among them, is 32 bits, as every grid
// the profile was written for holds them and as `writeGrid` writes them: a
// decoded tile is held as int32s, and its arithmetic stays exact in a
// float64, with room to spare.
export const isInt32 = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= -(2 ** 31) && (v as number) < 2 ** 31;

/** Whether `xNum` columns `xDenom` a degree go once round the Earth, which
 * a grid that wraps must: to a part in a billion, which matters only where
 * x-denom is fractional, as 1/30 for a column every 30°, and not exact as a
 * float. */
export function goesRound(xNum: number, xDenom: number): boolean {
  return Math.abs(xNum / xDenom - 360) <= 360e-9;
}

/** A parameter as a number: text, as tiles.py writes them, since the
 * metadata's CBOR holds no negative integer a writer could rely on; or a
 * CBOR number, if a writer used one. Undefined when it is neither. */
function numberOf(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && DECIMAL.test(value)) {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

// The tokenizer and the payload codec are not checked here, as routing's are
// not: a payload not in the profile's form is refused when it is read, and a
// tile is found by arithmetic, not by its term.
/** The parameters of a file that follows grid-tiles, or a GridError saying
 * why it cannot be read: another profile, an encoding or an overlap this
 * engine does not know, parameters missing or out of range, or a document
 * count other than a tile each. Parameters the profile does not name are
 * ignored. */
export function paramsOf(index: MokujiIndex): GridParams {
  if (index.profile?.id !== PROFILE) {
    throw new GridError(`the file follows ${index.profile ? `the profile ${index.profile.id}` : "no profile"}, not ${PROFILE}`);
  }
  const p = index.profile.params;
  const unusable = (key: string): never => {
    throw new GridError(`the file's ${PROFILE} parameters are not usable: ${key}`);
  };
  const num = (key: string, ok: (n: number) => boolean = () => true): number => {
    const n = numberOf(p[key]);
    if (n === undefined || !ok(n)) unusable(key);
    return n!;
  };
  const positive = (n: number) => n > 0;
  const count = (n: number) => Number.isSafeInteger(n) && n >= 1;

  // Named apart from the other parameters, so that a file written another
  // way says what this engine lacks rather than that a number is wrong.
  if (p["encoding"] !== ENCODING) {
    throw new GridError(`the file's tiles are encoded as ${JSON.stringify(p["encoding"] ?? null)}, not ${ENCODING}, the one this engine reads`);
  }
  if (numberOf(p["overlap"]) !== 1) {
    // A wider overlap is what a cubic would need (PROFILES.md); bilinear
    // reads a tile wherever a point falls only with exactly one.
    throw new GridError(`the file's tiles overlap by ${JSON.stringify(p["overlap"] ?? null)}, not 1, the one overlap this engine reads`);
  }
  const hasScale = p["scale"] !== undefined;
  if (hasScale === (p["scale-factor"] !== undefined || p["add-offset"] !== undefined)) {
    throw new GridError(`the file's ${PROFILE} parameters give metres by neither or both of scale and scale-factor`);
  }
  const wrapValue = p["wrap-x"] === undefined ? 0 : numberOf(p["wrap-x"]);
  if (wrapValue !== 0 && wrapValue !== 1) unusable("wrap-x");

  const params: GridParams = {
    xMin: num("x-min"),
    yMin: num("y-min"),
    xDenom: num("x-denom", positive),
    yDenom: num("y-denom", positive),
    xNum: num("x-num", count),
    yNum: num("y-num", count),
    tile: num("tile", count),
    overlap: 1,
    nodata: num("nodata", isInt32),
    encoding: ENCODING,
    wrap: wrapValue === 1,
  };
  if (params.wrap && !goesRound(params.xNum, params.xDenom)) {
    throw new GridError(`the file's ${PROFILE} parameters are not usable: wrap-x, where x-num / x-denom is not 360`);
  }
  // Bounded, so that 10 to its power is exact: a stored integer in metres
  // is then the one rounding the arithmetic in `metres` makes.
  if (hasScale) params.scale = num("scale", (n) => Number.isSafeInteger(n) && Math.abs(n) <= MAX_SCALE);
  else {
    params.scaleFactor = num("scale-factor");
    params.addOffset = num("add-offset");
  }
  // A file with no payload at all would read as no value everywhere, which
  // is not what any writer of the profile means by it. Bit 1 of the flags
  // (SPEC.md §3), which the library keeps to itself.
  if (!(index.flags & 2)) throw new GridError("the file has no payload, where the profile keeps its tiles");
  const docs = tilesAcross(params) * tilesDown(params);
  if (index.numDocs !== docs) throw new GridError(`the file has ${index.numDocs} documents, not one for each of ${docs} tiles`);
  return params;
}

/** How many columns of tiles the grid is cut into. */
export function tilesAcross(params: Pick<GridParams, "xNum" | "tile">): number {
  return Math.ceil(params.xNum / params.tile);
}

/** How many rows of tiles the grid is cut into. */
export function tilesDown(params: Pick<GridParams, "yNum" | "tile">): number {
  return Math.ceil(params.yNum / params.tile);
}

/** A tile's points, as they are stored: `width` by `height`, row by row
 * from the south-west, `nodata` for a point with no value; each a 32-bit
 * integer, or a GridError. */
export function encodeTile(values: ArrayLike<number>, width: number, height: number, nodata: number): Uint8Array {
  if (!(Number.isSafeInteger(width) && width >= 1 && Number.isSafeInteger(height) && height >= 1)) {
    throw new GridError("a tile is at least a point a side");
  }
  if (values.length !== width * height) throw new GridError("a tile's points are not width by height");
  if (!isInt32(nodata)) throw new GridError("nodata is not a 32-bit integer");
  for (let i = 0; i < values.length; i++) if (!isInt32(values[i])) throw new GridError("a tile's point is not a 32-bit integer");
  const out: number[] = [];
  for (let i = 0; i < values.length; i++) {
    const x = i % width;
    const left = x ? values[i - 1]! : nodata;
    const up = i >= width ? values[i - width]! : nodata;
    const upperLeft = x && i >= width ? values[i - width - 1]! : nodata;
    const d = values[i]! - (left + up - upperLeft);
    // Zigzag and varint in arithmetic, not bit operators, which would cut a
    // difference to 32 bits: of three 32-bit values, it is under 2^34.
    let v = d < 0 ? -2 * d - 1 : 2 * d;
    while (v >= 0x80) {
      out.push((v % 0x80) | 0x80);
      v = Math.floor(v / 0x80);
    }
    out.push(v);
  }
  return Uint8Array.from(out);
}

/** A tile's payload decoded, `width` by `height` points; or a GridError for
 * one not in the profile's form, a point that is not a 32-bit integer among
 * it. */
export function decodeTile(bytes: Uint8Array, width: number, height: number, nodata: number): Int32Array {
  const n = width * height;
  // Every point takes a byte at least: checked before the points are held,
  // so that parameters claiming a huge tile cost nothing on a short payload.
  if (bytes.length < n) throw new GridError("a tile's payload is shorter than its points");
  const values = new Int32Array(n);
  let pos = 0;
  for (let i = 0; i < n; i++) {
    let v = 0;
    let shift = 1;
    for (;;) {
      const b = bytes[pos++];
      if (b === undefined) throw new GridError("a tile's payload ends inside its points");
      v += (b & 0x7f) * shift;
      shift *= 0x80;
      if (b < 0x80) break;
    }
    if (!Number.isSafeInteger(v)) throw new GridError("a tile's payload holds a difference too large to read exactly");
    const d = v % 2 ? -(v + 1) / 2 : v / 2;
    const x = i % width;
    const left = x ? values[i - 1]! : nodata;
    const up = i >= width ? values[i - width]! : nodata;
    const upperLeft = x && i >= width ? values[i - width - 1]! : nodata;
    const value = left + up - upperLeft + d;
    // Refused, not wrapped: a value past 32 bits is no writer's, and taken
    // as it came it could pass 2^53, where the next point would be rounded.
    if (!isInt32(value)) throw new GridError("a tile's payload holds a point that is not a 32-bit integer");
    values[i] = value;
  }
  if (pos !== bytes.length) throw new GridError("a tile's payload has bytes past its points");
  return values;
}
