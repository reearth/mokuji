// The geoid height at a point, from a file tiles.py built, a tile read at a
// time, checked against the whole grid in memory.
//
//   node height.mjs                       the table in README.md: each file's
//                                         every tile checked point by point, then
//                                         2,000 random points and the points on
//                                         its grid lines and edges
//   node height.mjs 138.2839817 37.1237864  one point, from each file
//
// A point is interpolated as japan-geoid-go's GetHeight does — bilinear over
// the four grid points around it, NaN if any of them has no value or the point
// is off the grid — so a value read here and one from the grid in memory are
// the same number, not merely close.

import { openAsBlob, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { MokujiIndex } from "../../js/dist/index.js";

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
// Each file, the grid it is checked against, and the grid as published.
const FILES = [
  ["geoid2024.mokuji", "grids/JPGEO2024.bin.gz"],
  ["geoid2024-hrefconv.mokuji", "grids/JPGEO2024+Hrefconv2024.bin.gz"],
  ["geoid2011.mokuji", "grids/gsigeo2011_ver2_2.bin.gz"],
  ["egm2008-2_5.mokuji", "grids/geoids/egm2008-2_5.pgm", "grids/egm2008-2_5.tar.bz2"],
];
const SAMPLE = 2000;
// Private, as every `x-` profile is, until `grid-tiles` in PROFILES.md is
// settled.
const PROFILE = "x-grid-tiles";

/** Bilinear, as japan-geoid-go's math.go writes it, so the rounding agrees. */
function bilinear(xf, yf, v00, v01, v10, v11) {
  if (xf === 0 && yf === 0) return v00;
  if (xf === 0) return v00 * (1 - yf) + v10 * yf;
  if (yf === 0) return v00 * (1 - xf) + v01 * xf;
  return v00 * (1 - xf) * (1 - yf) + v01 * xf * (1 - yf) + v10 * (1 - xf) * yf + v11 * xf * yf;
}

/** A stored value in metres: over a power of ten, as japan-geoid-go divides,
 * or an offset plus a factor times it, as GeographicLib reads its PGM. */
function metres(info, v) {
  if (v === info.nodata) return NaN;
  return info.scale !== undefined ? v / 10 ** -info.scale : info.addOffset + info.scaleFactor * v;
}

/** GetHeight over a grid of `info`, its points read by `at(ix, iy)`, raw. A
 * grid that wraps reads column `xNum` as column 0, and asks `at` for it as
 * column `xNum`, which a tile holds as its overlap. */
async function interpolate(info, at, lng, lat) {
  let gx = (lng - info.xMin) * info.xDenom;
  const gy = (lat - info.yMin) * info.yDenom;
  if (info.wrap) gx = ((gx % info.xNum) + info.xNum) % info.xNum;
  if (gx < 0 || gy < 0) return NaN;
  const ix = Math.floor(gx);
  const iy = Math.floor(gy);
  if (ix >= info.xNum || iy >= info.yNum) return NaN;
  const value = async (x, y) => metres(info, await at(x, y));
  const right = info.wrap || ix < info.xNum - 1;
  const above = iy < info.yNum - 1;
  return bilinear(
    gx - ix,
    gy - iy,
    await value(ix, iy),
    right ? await value(ix + 1, iy) : NaN,
    above ? await value(ix, iy + 1) : NaN,
    right && above ? await value(ix + 1, iy + 1) : NaN,
  );
}

/** A file of the `x-grid-tiles` profile (`grid-tiles` in PROFILES.md, a
 * candidate), read a tile at a time. */
export class GeoidTiles {
  static async open(source) {
    return new GeoidTiles(await MokujiIndex.open(source));
  }

  constructor(index) {
    if (index.profile?.id !== PROFILE) {
      throw new Error(`the file follows ${index.profile ? `the profile ${index.profile.id}` : "no profile"}, not ${PROFILE}`);
    }
    const a = index.profile.params;
    if (a.encoding !== "planar-zigzag-varint" || a.overlap !== "1") {
      throw new Error(`${PROFILE}: an encoding or overlap this reader does not know`);
    }
    if ((a.scale === undefined) === (a["scale-factor"] === undefined)) {
      throw new Error("grid-tiles: says its values in metres by neither or both of scale and scale-factor");
    }
    const num = (key) => {
      const v = Number(a[key]);
      if (!Number.isFinite(v)) throw new Error(`grid-tiles: ${key} is not a number`);
      return v;
    };
    this.index = index;
    this.info = {
      xNum: num("x-num"),
      yNum: num("y-num"),
      xDenom: num("x-denom"),
      yDenom: num("y-denom"),
      xMin: num("x-min"),
      yMin: num("y-min"),
      tile: num("tile"),
      ...(a.scale !== undefined
        ? { scale: num("scale") }
        : { scaleFactor: num("scale-factor"), addOffset: num("add-offset") }),
      wrap: a["wrap-x"] === "1",
      nodata: num("nodata"),
    };
    this.across = Math.ceil(this.info.xNum / this.info.tile);
    this.tiles = new Map();
  }

  /** The height at a point, in metres; NaN where the grid has none. */
  async height(lng, lat) {
    // The four points are in one tile, the one holding the lower-left of
    // them: tiles overlap by a row and a column.
    const T = this.info.tile;
    let tile = null;
    return interpolate(this.info, async (x, y) => {
      tile ??= await this.tile(Math.floor(y / T), Math.floor(x / T));
      return tile.values ? tile.values[(y - tile.y0) * tile.width + (x - tile.x0)] : this.info.nodata;
    }, lng, lat);
  }

  /** Tile (r, c), read by its document ID and decoded; held once read. */
  async tile(r, c) {
    const doc = r * this.across + c;
    const held = this.tiles.get(doc);
    if (held) return held;
    const { xNum, yNum, tile: T, nodata, wrap } = this.info;
    const [bytes] = await this.index.payloadBytes([doc]);
    const x0 = c * T;
    const y0 = r * T;
    const width = Math.min(T + 1, xNum + (wrap ? 1 : 0) - x0);
    const height = Math.min(T + 1, yNum - y0);
    let values = null;
    if (bytes.length) {
      // Zigzag varints, each the difference from left + up − upper-left,
      // `nodata` off the tile.
      values = new Array(width * height);
      let pos = 0;
      for (let i = 0; i < width * height; i++) {
        let v = 0;
        let shift = 1;
        for (;;) {
          const b = bytes[pos++];
          if (b === undefined) throw new Error(`tile ${doc} ends early`);
          v += (b & 0x7f) * shift;
          shift *= 128;
          if (b < 0x80) break;
        }
        const d = v % 2 ? -(v + 1) / 2 : v / 2;
        const x = i % width;
        const left = x ? values[i - 1] : nodata;
        const up = i >= width ? values[i - width] : nodata;
        const upperLeft = x && i >= width ? values[i - width - 1] : nodata;
        values[i] = left + up - upperLeft + d;
      }
      if (pos !== bytes.length) throw new Error(`tile ${doc} has bytes left over`);
    }
    const out = { x0, y0, width, values };
    this.tiles.set(doc, out);
    return out;
  }
}

/** The grid, whole: a japan-geoid-go grid as its FromBinary reads it, or
 * GeographicLib's PGM, its rows turned to run from the south. */
function wholeGrid(path) {
  const { info, points } = path.endsWith(".pgm") ? pgmGrid(path) : japanGeoidGrid(path);
  const at = (x, y) => points[y * info.xNum + (info.wrap && x === info.xNum ? 0 : x)];
  return { info, at, height: (lng, lat) => interpolate(info, at, lng, lat) };
}

function japanGeoidGrid(path) {
  const raw = gunzipSync(readFileSync(path));
  const view = new DataView(raw.buffer, raw.byteOffset);
  const info = {
    xNum: view.getUint16(0, true),
    yNum: view.getUint16(2, true),
    xDenom: view.getUint16(4, true),
    yDenom: view.getUint16(6, true),
    xMin: view.getFloat32(8, true),
    yMin: view.getFloat32(12, true),
    scale: -4,
    wrap: false,
    nodata: 9990000,
  };
  const n = info.xNum * info.yNum;
  const points = new Int32Array(n);
  let left = info.nodata;
  let upperLeft = info.nodata;
  for (let pos = 0; pos < n; pos++) {
    const up = pos >= info.xNum ? points[pos - info.xNum] : info.nodata;
    const cur = left + up - upperLeft + view.getInt32(28 + 4 * pos, true);
    points[pos] = cur;
    left = cur;
    upperLeft = up;
  }
  return { info, points };
}

function pgmGrid(path) {
  const raw = readFileSync(path);
  const header = {};
  const fields = [];
  let pos = 0;
  while (fields.length < 4) {
    const end = raw.indexOf(10, pos);
    if (end < 0) throw new Error(`${path}: the header does not end`);
    const line = raw.subarray(pos, end).toString("ascii");
    pos = end + 1;
    if (line.startsWith("#")) {
      const [key, ...value] = line.slice(1).trim().split(" ");
      header[key] = value.join(" ").trim();
    } else fields.push(...line.split(/\s+/).filter(Boolean));
  }
  const [w, h] = [Number(fields[1]), Number(fields[2])];
  // What tiles.py checks too: a whole-Earth grid of square cells, from 90°N
  // and 0°E. GDAL reads the same values (README.md).
  if (fields[0] !== "P5" || fields[3] !== "65535" || header.Origin !== "90N 0E" || 360 * (h - 1) !== 180 * w) {
    throw new Error(`${path}: not a GeographicLib geoid PGM this reads`);
  }
  if (raw.length - pos < 2 * w * h) throw new Error(`${path}: is cut short`);
  const info = {
    xNum: w,
    yNum: h,
    xDenom: w / 360,
    yDenom: (h - 1) / 180,
    xMin: 0,
    yMin: -90,
    scaleFactor: Number(header.Scale),
    addOffset: Number(header.Offset),
    wrap: true,
    nodata: 9990000,
  };
  const view = new DataView(raw.buffer, raw.byteOffset + pos);
  const points = new Int32Array(w * h);
  for (let y = 0; y < h; y++) {
    const north = (h - 1 - y) * w;
    for (let x = 0; x < w; x++) points[y * w + x] = view.getUint16(2 * (north + x));
  }
  return { info, points };
}

/** Repeatable points over the grid's extent. */
function* sample(info, count, seed = 1) {
  let s = seed;
  const random = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = 0; i < count; i++) {
    const across = info.wrap ? info.xNum : info.xNum - 1;
    yield [info.xMin + (random() * across) / info.xDenom, info.yMin + (random() * (info.yNum - 1)) / info.yDenom];
  }
}

/** Points the random ones all but never hit: on grid lines, where
 * interpolation takes its one-direction branches, and on the grid's east and
 * north edges, which the last column and row of tiles exist for. i / xDenom
 * times xDenom is not always i again, so some fall a hair off their line;
 * both sides read them alike, so that costs coverage, not a false pass. */
function* lines(info, count = 200) {
  const x = (i) => info.xMin + i / info.xDenom;
  const y = (j) => info.yMin + j / info.yDenom;
  const [xs, ys] = [info.xNum - 1, info.yNum - 1];
  for (let k = 0; k < count; k++) {
    const i = Math.round((k * 7919) % xs);
    const j = Math.round((k * 104729) % ys);
    yield [x(i), y(j)]; // a grid point
    yield [x(i), y(j + 0.5)]; // on a meridian line
    yield [x(i + 0.5), y(j)]; // on a parallel line
    yield [x(xs), y(j + 0.5)]; // the east edge
    yield [x(i + 0.5), y(ys)]; // the north edge
    if (info.wrap) yield [x(xs + 0.5), y(j + 0.5)]; // across the seam at 360°
  }
  yield [x(xs), y(ys)];
}

/** Every tile of the file against the grid, point by point; the number of
 * tiles that disagree. */
async function checkTiles(tiles, whole) {
  const { xNum, yNum, tile: T, nodata } = tiles.info;
  const down = Math.ceil(yNum / T);
  let wrong = 0;
  for (let r = 0; r < down; r++) {
    for (let c = 0; c < tiles.across; c++) {
      const t = await tiles.tile(r, c);
      const height = Math.min(T + 1, yNum - t.y0);
      let ok = true;
      for (let y = t.y0; y < t.y0 + height && ok; y++) {
        for (let x = t.x0; x < t.x0 + t.width && ok; x++) {
          const v = t.values ? t.values[(y - t.y0) * t.width + (x - t.x0)] : nodata;
          ok = v === whole.at(x, y);
        }
      }
      if (!ok) {
        wrong++;
        console.error(`tile r${r}c${c} disagrees with the grid`);
      }
    }
  }
  tiles.tiles.clear();
  return wrong;
}

const same = (a, b) => a === b || (Number.isNaN(a) && Number.isNaN(b));
// Thousands of bytes, as tools/README.md counts them.
const size = (bytes) => (bytes < 1000 ? `${bytes} B` : `${(bytes / 1000).toFixed(1)} KB`);
const reads = (n) => `${n} read${n === 1 ? "" : "s"}`;

async function table() {
  console.log("| File | Size | Published | Open | A point with a value, p50 | max | Points without one | Tiles checked | Points checked |");
  console.log("|---|---|---|---|---|---|---|---|---|");
  for (const [file, grid, published = grid] of FILES) {
    const whole = wholeGrid(here(grid));
    const tiles = await GeoidTiles.open(await openAsBlob(here(file)));
    const opened = { ...tiles.index.stats };
    const wrongTiles = await checkTiles(tiles, whole);
    const tileCount = tiles.across * Math.ceil(tiles.info.yNum / tiles.info.tile);
    const points = [...sample(whole.info, SAMPLE)];
    const random = points.length;
    points.push(...lines(whole.info));
    const counts = [];
    const bytes = [];
    const empty = [];
    let agree = 0;
    for (const [n, [lng, lat]] of points.entries()) {
      // A point on its own, as a page asked for one would read it.
      tiles.tiles.clear();
      tiles.index.resetStats();
      const h = await tiles.height(lng, lat);
      const { requests, bytes: read } = tiles.index.stats;
      // The cost is of the random points; the rest are there to be checked.
      if (n >= random) {
      } else if (Number.isNaN(h)) empty.push(read);
      else {
        counts.push(requests);
        bytes.push(read);
      }
      const want = await whole.height(lng, lat);
      // Round the Earth, the same point a turn west or east is the same
      // value, read through the same tile; to a nanometre, since adding 360
      // moves the last bit of a longitude.
      const turned = whole.info.wrap ? [await tiles.height(lng - 360, lat), await tiles.height(lng + 360, lat)] : [];
      const near = (t) => same(t, want) || Math.abs(t - want) < 1e-9;
      if (same(h, want) && turned.every(near)) agree++;
      else console.error(`${file}: ${lng}, ${lat}: ${h} (${turned}) against ${want}`);
    }
    const sorted = (xs) => [...xs].sort((a, b) => a - b);
    const p50 = (xs) => sorted(xs)[Math.floor(xs.length / 2)] ?? 0;
    const max = (xs) => sorted(xs).at(-1) ?? 0;
    console.log(
      `| ${file} | ${size(readFileSync(here(file)).length)} | ${size(readFileSync(here(published)).length)} ` +
        `| ${reads(opened.requests)}, ${size(opened.bytes)} | ${reads(p50(counts))}, ${size(p50(bytes))} ` +
        `| ${reads(max(counts))}, ${size(max(bytes))} | ${empty.length} of ${random}` +
        `${empty.length ? `, ${size(p50(empty))} p50` : ""} | ${tileCount - wrongTiles} of ${tileCount} ` +
        `| ${agree} of ${points.length} |`,
    );
    if (agree !== points.length || wrongTiles) process.exitCode = 1;
  }
}

async function point(lng, lat) {
  for (const [file] of FILES) {
    const tiles = await GeoidTiles.open(await openAsBlob(here(file)));
    tiles.index.resetStats();
    const h = await tiles.height(lng, lat);
    const { requests, bytes } = tiles.index.stats;
    console.log(`${file}: ${Number.isNaN(h) ? "no value" : h.toFixed(6) + " m"}  (${reads(requests)}, ${size(bytes)})`);
  }
}

const args = process.argv.slice(2);
if (args.length === 2) await point(Number(args[0]), Number(args[1]));
else if (args.length === 0) await table();
else {
  console.error("usage: node height.mjs [<lng> <lat>]");
  process.exit(2);
}
