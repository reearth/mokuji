// A value at a point — a geoid height, or the height of the ground — from a
// file tiles.py built, a tile read at a time by the engine `mokuji/grid`,
// checked against the whole grid in memory.
//
//   node height.mjs                       the table in README.md: each file's
//                                         every tile checked point by point, then
//                                         2,000 random points and the points on
//                                         its grid lines and edges
//   node height.mjs 138.7274 35.3606      one point, from each file
//
// A point is interpolated as japan-geoid-go's GetHeight does — bilinear over
// the four grid points around it, NaN if any of them has no value or the point
// is off the grid — so a value read here and one from the grid in memory are
// the same number, not merely close.

import { existsSync, openAsBlob, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { GridTiles } from "../../js/dist/grid/index.js";

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
// Each file, the grid it is checked against, and the files as published. The
// terrain's grid is the one tiles.py resampled from Mapterhorn's tiles and
// wrote whole (`--whole`): what is checked is the tiling, not the resampling.
const FILES = [
  ["egm2008-2_5.mokuji", "grids/geoids/egm2008-2_5.pgm", ["grids/egm2008-2_5.tar.bz2"]],
  ["fuji.mokuji", "grids/fuji.i32", [3625, 3626, 3627].flatMap((x) => [1616, 1617, 1618].map((y) => `grids/mapterhorn/12-${x}-${y}.webp`))],
];
const SAMPLE = 2000;

/** The files built, and their grids present: either may be fetched and built
 * without the other (`fetch-grids.sh terrain`). */
function present(grids = true) {
  return FILES.filter(([file, grid]) => {
    const missing = [file, ...(grids ? [grid] : [])].filter((f) => !existsSync(here(f)));
    if (missing.length) console.error(`skipping ${file}: no ${missing.join(" or ")}`);
    return !missing.length;
  });
}

// The files are read by the engine, `mokuji/grid`. The whole grid is
// interpolated here, apart from it, by the same rules: japan-geoid-go's
// arithmetic, the engine's wrap, and its edges. The check is that the
// tiles, where they are placed, the parameters and the decoding give the
// grid's own numbers; the rules themselves are not checked, since both
// sides follow them.

/** Bilinear, as japan-geoid-go's math.go writes it, so the rounding agrees. */
function bilinear(xf, yf, v00, v01, v10, v11) {
  if (xf === 0 && yf === 0) return v00;
  if (xf === 0) return v00 * (1 - yf) + v10 * yf;
  if (yf === 0) return v00 * (1 - xf) + v01 * xf;
  return v00 * (1 - xf) * (1 - yf) + v01 * xf * (1 - yf) + v10 * (1 - xf) * yf + v11 * xf * yf;
}

/** A coordinate past the last column or row by no more than rounding, as
 * on it: as the engine takes a point given as exactly the east or north
 * edge, so that both sides give it a value. */
function ontoEdge(g, last, coord, min, denom) {
  const slack = 4 * Number.EPSILON * ((Math.abs(coord) + Math.abs(min)) * denom + last);
  return Number.isFinite(g) && g > last && g - last <= slack ? last : g;
}

/** GetHeight over the whole grid, its points read by `at(ix, iy)`. A grid
 * that wraps reads column `xNum` as column 0. */
function interpolate(info, at, lng, lat) {
  let gx = (lng - info.xMin) * info.xDenom;
  const gy = ontoEdge((lat - info.yMin) * info.yDenom, info.yNum - 1, lat, info.yMin, info.yDenom);
  if (info.wrap) gx = ((gx % info.xNum) + info.xNum) % info.xNum;
  else gx = ontoEdge(gx, info.xNum - 1, lng, info.xMin, info.xDenom);
  if (gx < 0 || gy < 0) return NaN;
  const ix = Math.floor(gx);
  const iy = Math.floor(gy);
  if (ix >= info.xNum || iy >= info.yNum) return NaN;
  // A stored value in metres: over a power of ten, as japan-geoid-go
  // divides, or an offset plus a factor times it, as GeographicLib reads its PGM.
  const value = (x, y) => {
    const v = at(x, y);
    if (v === info.nodata) return NaN;
    if (info.scale !== undefined) return info.scale < 0 ? v / 10 ** -info.scale : v * 10 ** info.scale;
    return info.addOffset + info.scaleFactor * v;
  };
  const right = info.wrap || ix < info.xNum - 1;
  const above = iy < info.yNum - 1;
  return bilinear(
    gx - ix,
    gy - iy,
    value(ix, iy),
    right ? value(ix + 1, iy) : NaN,
    above ? value(ix, iy + 1) : NaN,
    right && above ? value(ix + 1, iy + 1) : NaN,
  );
}

/** The grid, whole: GeographicLib's PGM, its rows turned to run from the
 * south, or the grid tiles.py resampled from Mapterhorn's tiles, as its
 * `--whole` writes it. */
function wholeGrid(path) {
  const { info, points } = path.endsWith(".pgm") ? pgmGrid(path) : wholeInts(path);
  const at = (x, y) => points[y * info.xNum + (info.wrap && x === info.xNum ? 0 : x)];
  return { info, at, height: (lng, lat) => interpolate(info, at, lng, lat) };
}

/** A grid as tiles.py's `--whole` writes it: little-endian int32s, row by
 * row from the south, and beside them its parameters as JSON. */
function wholeInts(path) {
  const p = JSON.parse(readFileSync(`${path}.json`, "utf8"));
  const raw = readFileSync(path);
  const info = {
    xNum: p["x-num"],
    yNum: p["y-num"],
    xDenom: p["x-denom"],
    yDenom: p["y-denom"],
    xMin: p["x-min"],
    yMin: p["y-min"],
    scale: p.scale,
    wrap: false,
    nodata: 9990000,
  };
  if (raw.length !== 4 * info.xNum * info.yNum) throw new Error(`${path}: not ${info.xNum} by ${info.yNum} int32s`);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const points = Int32Array.from({ length: info.xNum * info.yNum }, (_, i) => view.getInt32(4 * i, true));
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
  // Where each tile is and how large, from the grid's own numbers and the
  // tile size the file gives, not from the engine, so that a tile the engine
  // placed wrongly would not be checked against the same wrong place.
  const { xNum, yNum, wrap, nodata } = whole.info;
  const T = tiles.params.tile;
  let wrong = 0;
  for (let r = 0; r < Math.ceil(yNum / T); r++) {
    for (let c = 0; c < Math.ceil(xNum / T); c++) {
      const t = await tiles.tile(r, c);
      const [x0, y0] = [c * T, r * T];
      const width = Math.min(T + 1, xNum + (wrap ? 1 : 0) - x0);
      const height = Math.min(T + 1, yNum - y0);
      let ok = t.values === null || t.values.length === width * height;
      for (let y = y0; y < y0 + height && ok; y++) {
        for (let x = x0; x < x0 + width && ok; x++) {
          const v = t.values ? t.values[(y - y0) * width + (x - x0)] : nodata;
          ok = v === whole.at(x, y);
        }
      }
      if (!ok) {
        wrong++;
        console.error(`tile r${r}c${c} disagrees with the grid`);
      }
    }
  }
  tiles.clearTiles();
  return wrong;
}

const same = (a, b) => a === b || (Number.isNaN(a) && Number.isNaN(b));
// Thousands of bytes, as tools/README.md counts them.
const size = (bytes) => (bytes < 1000 ? `${bytes} B` : `${(bytes / 1000).toFixed(1)} KB`);
const reads = (n) => `${n} read${n === 1 ? "" : "s"}`;

async function table() {
  console.log("| File | Size | Published | Open | A point with a value, p50 | max | Points without one | Tiles checked | Points checked |");
  console.log("|---|---|---|---|---|---|---|---|---|");
  for (const [file, grid, published] of present()) {
    const whole = wholeGrid(here(grid));
    const tiles = await GridTiles.open(await openAsBlob(here(file)));
    const opened = { ...tiles.index.stats };
    const wrongTiles = await checkTiles(tiles, whole);
    const tileCount = tiles.across * tiles.down;
    const points = [...sample(whole.info, SAMPLE)];
    const random = points.length;
    points.push(...lines(whole.info));
    const counts = [];
    const bytes = [];
    const empty = [];
    let agree = 0;
    for (const [n, [lng, lat]] of points.entries()) {
      // A point on its own, as a page asked for one would read it.
      tiles.clearTiles();
      tiles.index.resetStats();
      const h = await tiles.value(lng, lat);
      const { requests, bytes: read } = tiles.index.stats;
      // The cost is of the random points; the rest are there to be checked.
      if (n >= random) {
      } else if (Number.isNaN(h)) empty.push(read);
      else {
        counts.push(requests);
        bytes.push(read);
      }
      const want = whole.height(lng, lat);
      // Round the Earth, the same point a turn west or east is the same
      // value, read through the same tile; to a nanometre, since adding 360
      // moves the last bit of a longitude.
      const turned = whole.info.wrap ? [await tiles.value(lng - 360, lat), await tiles.value(lng + 360, lat)] : [];
      const near = (t) => same(t, want) || Math.abs(t - want) < 1e-9;
      if (same(h, want) && turned.every(near)) agree++;
      else console.error(`${file}: ${lng}, ${lat}: ${h} (${turned}) against ${want}`);
    }
    const sorted = (xs) => [...xs].sort((a, b) => a - b);
    const p50 = (xs) => sorted(xs)[Math.floor(xs.length / 2)] ?? 0;
    const max = (xs) => sorted(xs).at(-1) ?? 0;
    console.log(
      `| ${file} | ${size(readFileSync(here(file)).length)} | ${size(published.reduce((n, f) => n + readFileSync(here(f)).length, 0))} ` +
        `| ${reads(opened.requests)}, ${size(opened.bytes)} | ${reads(p50(counts))}, ${size(p50(bytes))} ` +
        `| ${reads(max(counts))}, ${size(max(bytes))} | ${empty.length} of ${random}` +
        `${empty.length ? `, ${size(p50(empty))} p50` : ""} | ${tileCount - wrongTiles} of ${tileCount} ` +
        `| ${agree} of ${points.length} |`,
    );
    if (agree !== points.length || wrongTiles) process.exitCode = 1;
  }
}

async function point(lng, lat) {
  for (const [file] of present(false)) {
    const tiles = await GridTiles.open(await openAsBlob(here(file)));
    tiles.index.resetStats();
    const h = await tiles.value(lng, lat);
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
