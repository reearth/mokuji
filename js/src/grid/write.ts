// The writer of grid-tiles files (PROFILES.md, Candidates): a grid of
// integers, already read, cut into tiles, a tile a document. It writes what
// demo/grid/tiles.py writes from the same grid: the same documents, terms
// and parameters, each parameter as text, as tiles.py records them. Reading
// a publisher's own format is the caller's, so that the engine is bound to
// no one format.

import { MokujiBuilder, encodeMetadata, writeParams } from "../writer.js";
import type { Metadata, WriteOptions } from "../writer.js";
import { ENCODING, GridError, MAX_SCALE, PROFILE, encodeTile, goesRound, isInt32, tilesAcross, tilesDown } from "./profile.js";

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

const DECIMAL = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;

/** A float as Python's repr() writes it, which tiles.py records `x-min` and
 * `y-min` by: the shortest digits that read back as it, as JavaScript's own,
 * but `.0` on a whole number, and an exponent from 1e16 and below 1e-4,
 * written with a sign and two digits at least. */
export function pythonFloat(x: number): string {
  if (!Number.isFinite(x)) throw new GridError("a parameter is not a finite number");
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const [mantissa, e] = Math.abs(x).toExponential().split("e") as [string, string];
  const exp = Number(e);
  const digits = mantissa.replace(".", "");
  const sign = x < 0 ? "-" : "";
  if (exp < -4 || exp >= 16) {
    const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    return `${sign}${m}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
  }
  if (exp < 0) return `${sign}0.${"0".repeat(-exp - 1)}${digits}`;
  const whole = digits.padEnd(exp + 1, "0");
  return `${sign}${whole.slice(0, exp + 1)}.${whole.slice(exp + 1) || "0"}`;
}

/** A number as tiles.py's `str()` writes it: an int as an int, else a
 * float. JavaScript has one kind of number, so a whole one is taken for an
 * int, as tiles.py's counts and spacings are. */
const pythonNumber = (x: number): string => (Number.isSafeInteger(x) ? String(x) : pythonFloat(x));

/** A grid-tiles file holding `input`'s grid. */
export async function writeGrid(input: GridInput): Promise<Uint8Array> {
  const { values, xNum, yNum, xMin, yMin, xDenom, yDenom } = input;
  const T = input.tile ?? 64;
  const wrap = input.wrap ?? false;
  const nodata = input.nodata ?? 9990000;
  const refuse = (what: string): never => {
    throw new GridError(`the grid cannot be written: ${what}`);
  };
  const count = (n: number) => Number.isSafeInteger(n) && n >= 1;
  if (!count(xNum) || !count(yNum)) refuse("x-num and y-num are at least 1");
  if (!count(T)) refuse("the tile is at least 1 point a side");
  if (!Number.isFinite(xMin) || !Number.isFinite(yMin)) refuse("x-min and y-min are finite numbers");
  if (!(Number.isFinite(xDenom) && xDenom > 0 && Number.isFinite(yDenom) && yDenom > 0)) refuse("x-denom and y-denom are positive");
  if (typeof wrap !== "boolean") refuse("wrap is a boolean");
  if (wrap && !goesRound(xNum, xDenom)) refuse("a grid that wraps goes once round the Earth, x-num / x-denom being 360");
  if (!isInt32(nodata)) refuse("nodata is a 32-bit integer");
  if (values.length !== xNum * yNum) refuse("the values are not x-num by y-num");
  for (let i = 0; i < values.length; i++) if (!isInt32(values[i])) refuse("a value is not a 32-bit integer");

  const scaleParams: Record<string, string> = {};
  const hasFactor = input.scaleFactor !== undefined || input.addOffset !== undefined;
  if ((input.scale !== undefined) === hasFactor) refuse("metres are given by either scale or scale-factor and add-offset");
  if (input.scale !== undefined) {
    if (!(Number.isSafeInteger(input.scale) && Math.abs(input.scale) <= MAX_SCALE)) refuse(`scale is a power of ten, an integer from -${MAX_SCALE} to ${MAX_SCALE}`);
    scaleParams["scale"] = String(input.scale);
  } else {
    for (const [key, v] of [["scale-factor", input.scaleFactor], ["add-offset", input.addOffset]] as const) {
      if (typeof v === "string") {
        if (!DECIMAL.test(v) || !Number.isFinite(Number(v))) refuse(`${key} is not a decimal number`);
        scaleParams[key] = v;
      } else if (typeof v === "number" && Number.isFinite(v)) {
        scaleParams[key] = pythonFloat(v);
      } else {
        refuse(`${key} is not a finite number`);
      }
    }
  }

  const across = tilesAcross({ xNum, tile: T });
  const down = tilesDown({ yNum, tile: T });
  const columns = xNum + (wrap ? 1 : 0);
  // As tiles.py writes them: a tile a payload block, so that a value reads
  // its tile and no other, and no frequencies, which a tile's term has none of.
  const options: WriteOptions = { docsPerPayloadBlock: 1, hasFreqs: false };
  const builder = new MokujiBuilder(options);
  // Both numbers padded to one width, so that the terms sort as the tiles do.
  const pad = String(Math.max(across, down) - 1).length;
  const kept: [string, number][] = [];
  for (let r = 0; r < down; r++) {
    for (let c = 0; c < across; c++) {
      // The tile's points with its overlap: past the last column of a grid
      // that wraps, column 0.
      const x0 = c * T;
      const y0 = r * T;
      const width = Math.min(T + 1, columns - x0);
      const height = Math.min(T + 1, yNum - y0);
      const points = new Int32Array(width * height);
      let any = false;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const v = values[(y0 + y) * xNum + ((x0 + x) % xNum)]!;
          points[y * width + x] = v;
          any ||= v !== nodata;
        }
      }
      // A tile with no value is a document with no term and no payload.
      if (!any) {
        builder.addDocument(new Uint8Array(0));
        continue;
      }
      const term = `r${String(r).padStart(pad, "0")}c${String(c).padStart(pad, "0")}`;
      kept.push([term, builder.addDocument(encodeTile(points, width, height, nodata))]);
    }
  }
  // A file holds a term at least (SPEC.md), and a grid with no value would
  // have none.
  if (kept.length === 0) refuse("the grid has no value at any point");
  for (const [term, doc] of kept) builder.addPosting(term, doc);

  const metadata = input.metadata;
  return builder.finish(
    encodeMetadata({
      ...metadata,
      // The caller's own first, so that they cannot misstate the block size.
      generatorParams: { ...(metadata.generatorParams ?? {}), ...writeParams(options), tile: T },
      tokenizerId: "identity",
      profile: {
        id: PROFILE,
        // Text, every one, as tiles.py writes them: the metadata's CBOR holds
        // no negative number, which a minimum, a scale or a no-data value
        // may be.
        params: {
          "x-num": String(xNum),
          "y-num": String(yNum),
          "x-denom": pythonNumber(xDenom),
          "y-denom": pythonNumber(yDenom),
          "x-min": pythonFloat(xMin),
          "y-min": pythonFloat(yMin),
          ...(wrap ? { "wrap-x": "1" } : {}),
          ...scaleParams,
          tile: String(T),
          overlap: "1",
          nodata: String(nodata),
          encoding: ENCODING,
        },
      },
    }),
  );
}
