import assert from "node:assert/strict";
import { test } from "node:test";
import { MokujiBuilder, MokujiIndex, encodeMetadata, writeParams } from "../dist/index.js";
import { GridError, GridTiles, PROFILE, TILES_KEPT, decodeTile, encodeTile, paramsOf, writeGrid } from "../dist/grid/index.js";

const SOURCE = { sources: [{ contentHash: "sha2-256:" + "0".repeat(64) }] };
const NODATA = 9990000;

/** Repeatable numbers in [0, 1). */
function random(seed) {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A grid of `xNum` by `yNum`, smooth with noise as a geoid is, with no value
 * where `hole(x, y)` says. */
function grid(xNum, yNum, seed, hole = () => false) {
  const r = random(seed);
  const values = new Int32Array(xNum * yNum);
  for (let y = 0; y < yNum; y++) {
    for (let x = 0; x < xNum; x++) {
      values[y * xNum + x] = hole(x, y) ? NODATA : Math.round(300000 + 4000 * x - 2500 * y + 900 * r() - 450);
    }
  }
  return values;
}

// 11 by 9 in tiles of 4, which divides neither: a corner of no value that
// covers tile r0c0 whole, overlap and all, and scattered points of none.
const JAPAN = {
  values: grid(11, 9, 1, (x, y) => (x <= 4 && y <= 4) || (x * 7 + y * 3) % 17 === 0),
  xNum: 11,
  yNum: 9,
  xMin: 120.5,
  yMin: 15.25,
  xDenom: 40,
  yDenom: 60,
  tile: 4,
  scale: -4,
  metadata: SOURCE,
};
// Round the Earth, in 30° steps, 12 by 7, in tiles of 5, as GeographicLib's
// EGM2008: a factor and an offset, and columns that wrap.
const EARTH = {
  values: grid(12, 7, 2, (x, y) => x === 3 && y === 2),
  xNum: 12,
  yNum: 7,
  xMin: 0,
  yMin: -90,
  xDenom: 1 / 30,
  yDenom: 1 / 30,
  tile: 5,
  wrap: true,
  scaleFactor: "0.003",
  addOffset: "-108",
  metadata: SOURCE,
};

const indexOf = async (input) => MokujiIndex.open(new Blob([await writeGrid(input)]));
const gridOf = async (input) => GridTiles.open(new Blob([await writeGrid(input)]));

/** A source over `bytes` that counts its reads. */
function counted(bytes) {
  const source = {
    reads: 0,
    size: bytes.length,
    read(offset, length) {
      source.reads++;
      return bytes.subarray(offset, offset + length);
    },
  };
  return source;
}

/** The value at a point from the grid whole, the four points read straight
 * from the array: as japan-geoid-go's GetHeight, independent of the tiles. */
function wholeValue(input, lng, lat) {
  const { values, xNum, yNum, xMin, yMin, xDenom, yDenom } = input;
  const wrap = input.wrap ?? false;
  const metres = (v) => {
    if (v === NODATA) return NaN;
    return input.scale !== undefined ? v / 10 ** -input.scale : Number(input.addOffset) + Number(input.scaleFactor) * v;
  };
  // A hair past the east or north edge, by rounding, is on it, as the
  // engine has it.
  const onto = (g, last, coord, min, denom) =>
    g > last && g - last <= 4 * Number.EPSILON * ((Math.abs(coord) + Math.abs(min)) * denom + last) ? last : g;
  let gx = (lng - xMin) * xDenom;
  const gy = onto((lat - yMin) * yDenom, yNum - 1, lat, yMin, yDenom);
  if (wrap) gx = ((gx % xNum) + xNum) % xNum;
  else gx = onto(gx, xNum - 1, lng, xMin, xDenom);
  if (!(gx >= 0 && gy >= 0)) return NaN;
  const ix = Math.floor(gx);
  const iy = Math.floor(gy);
  if (ix >= xNum || iy >= yNum) return NaN;
  const at = (x, y) => metres(values[y * xNum + (x % xNum)]);
  const right = wrap || ix < xNum - 1;
  const above = iy < yNum - 1;
  const [xf, yf] = [gx - ix, gy - iy];
  const v00 = at(ix, iy);
  const v01 = right ? at(ix + 1, iy) : NaN;
  const v10 = above ? at(ix, iy + 1) : NaN;
  const v11 = right && above ? at(ix + 1, iy + 1) : NaN;
  if (xf === 0 && yf === 0) return v00;
  if (xf === 0) return v00 * (1 - yf) + v10 * yf;
  if (yf === 0) return v00 * (1 - xf) + v01 * xf;
  return v00 * (1 - xf) * (1 - yf) + v01 * xf * (1 - yf) + v10 * (1 - xf) * yf + v11 * xf * yf;
}

/** Points on and between the grid lines, past each edge, on the last row and
 * column, across the seam where the grid wraps, and random ones. */
function points(input) {
  const { xNum, yNum, xMin, yMin, xDenom, yDenom } = input;
  const out = [];
  for (let i = -1; i <= 2 * xNum + 1; i++) {
    for (let j = -1; j <= 2 * yNum + 1; j++) out.push([xMin + i / 2 / xDenom, yMin + j / 2 / yDenom]);
  }
  const r = random(7);
  for (let k = 0; k < 500; k++) out.push([xMin + (r() * (xNum + 1)) / xDenom, yMin + (r() * yNum) / yDenom]);
  return out;
}

const same = (a, b) => a === b || (Number.isNaN(a) && Number.isNaN(b));

for (const [name, input] of [["a grid in tiles that do not divide it", JAPAN], ["a grid that wraps", EARTH]]) {
  test(`${name}: every point is the integer stored, and every value the whole grid's`, async () => {
    const tiles = await gridOf(input);
    const { xNum, yNum } = input;
    for (let y = 0; y < yNum; y++) {
      for (let x = 0; x < xNum; x++) {
        const v = input.values[y * xNum + x];
        assert.equal(await tiles.at(x, y), v === NODATA ? null : v, `(${x}, ${y})`);
      }
    }
    assert.equal(await tiles.at(-1, 0), input.wrap ? await tiles.at(xNum - 1, 0) : null);
    assert.equal(await tiles.at(xNum, 0), input.wrap ? await tiles.at(0, 0) : null);
    assert.equal(await tiles.at(0, yNum), null);
    assert.equal(await tiles.at(0, -1), null);
    await assert.rejects(tiles.at(0.5, 0), GridError);
    let values = 0;
    for (const [lng, lat] of points(input)) {
      const got = await tiles.value(lng, lat);
      const want = wholeValue(input, lng, lat);
      assert.ok(same(got, want), `(${lng}, ${lat}): ${got} against ${want}`);
      if (!Number.isNaN(got)) values++;
      if (input.wrap) {
        // A turn west or east is the same place; adding 360 moves the last
        // bit of a longitude, so to a nanometre.
        for (const turned of [lng - 360, lng + 360]) {
          const t = await tiles.value(turned, lat);
          assert.ok(same(t, want) || Math.abs(t - want) < 1e-9, `(${turned}, ${lat}): ${t} against ${want}`);
        }
      }
    }
    assert.ok(values > 100, "most points have a value");
    assert.ok(Number.isNaN(await tiles.value(NaN, input.yMin)));
    assert.ok(Number.isNaN(await tiles.value(Infinity, input.yMin)));
  });
}

test("a point on the east or north edge, as its coordinates are written, has a value", async () => {
  // Off the grid by rounding unless taken back onto it: (lng − xMin) × xDenom
  // for the east edge of a grid of arcseconds is not 948 but a hair over.
  // Both are such grids, found by trying origins on whole arcseconds.
  const input = { ...JAPAN, values: grid(775, 3, 4), xNum: 775, yNum: 3, xMin: 498961 / 3600, yMin: 126885 / 3600, xDenom: 3600, yDenom: 3600, tile: 32 };
  const tiles = await gridOf(input);
  const east = input.xMin + (input.xNum - 1) / input.xDenom;
  const north = input.yMin + (input.yNum - 1) / input.yDenom;
  assert.ok((east - input.xMin) * input.xDenom > input.xNum - 1, "the case the clamp is for, east");
  assert.ok((north - input.yMin) * input.yDenom > input.yNum - 1, "the case the clamp is for, north");
  for (const [lng, lat, x, y] of [[east, input.yMin, 774, 0], [input.xMin, north, 0, 2], [east, north, 774, 2]]) {
    assert.equal(await tiles.value(lng, lat), (await tiles.at(x, y)) / 10 ** 4);
  }
  // A step past the edge is off it still.
  assert.ok(Number.isNaN(await tiles.value(east + 0.5 / input.xDenom, input.yMin)));
  assert.ok(Number.isNaN(await tiles.value(input.xMin, north + 1e-9)));
});

test("the scale's two forms give metres as their publishers do", async () => {
  const japan = await gridOf(JAPAN);
  assert.equal(japan.params.scale, -4);
  // On the north-east corner, a grid point with a value: v / 10^4, but for
  // the last bit of a latitude a sixtieth of a degree from the minimum.
  const last = JAPAN.values[JAPAN.values.length - 1];
  assert.ok(Math.abs((await japan.value(JAPAN.xMin + 10 / 40, JAPAN.yMin + 8 / 60)) - last / 10 ** 4) < 1e-9);
  for (const factor of [{ scaleFactor: "0.003", addOffset: "-108" }, { scaleFactor: 0.003, addOffset: -108 }]) {
    const earth = await gridOf({ ...EARTH, ...factor });
    assert.equal(earth.params.scaleFactor, 0.003);
    assert.equal(earth.params.addOffset, -108);
    assert.equal(earth.params.scale, undefined);
    assert.equal(await earth.value(0, -90), -108 + 0.003 * EARTH.values[0]);
  }
});

test("a positive scale multiplies, and the largest either way are exact", async () => {
  for (const scale of [3, 20, -20]) {
    const tiles = await gridOf({ ...JAPAN, scale });
    // On a grid point, its x and y exact, so that the value is the point's.
    const stored = await tiles.at(10, 0);
    assert.equal(await tiles.value(JAPAN.xMin + 10 / 40, JAPAN.yMin), scale < 0 ? stored / 10 ** -scale : stored * 10 ** scale);
  }
});

test("the parameters are text, as tiles.py writes them", async () => {
  const japan = await indexOf(JAPAN);
  assert.deepEqual(japan.profile, {
    id: PROFILE,
    params: {
      "x-num": "11", "y-num": "9", "x-denom": "40", "y-denom": "60", "x-min": "120.5", "y-min": "15.25",
      scale: "-4", tile: "4", overlap: "1", nodata: "9990000", encoding: "planar-zigzag-varint",
    },
  });
  // Python's float repr: `.0` on a whole number, an exponent below 1e-4.
  const earth = await indexOf({ ...EARTH, scaleFactor: 0.00001, addOffset: -108 });
  assert.equal(earth.profile.params["x-min"], "0.0");
  assert.equal(earth.profile.params["y-min"], "-90.0");
  assert.equal(earth.profile.params["x-denom"], "0.03333333333333333");
  assert.equal(earth.profile.params["wrap-x"], "1");
  assert.equal(earth.profile.params["scale-factor"], "1e-05");
  assert.equal(earth.profile.params["add-offset"], "-108.0");
  assert.equal(earth.tokenizerId, "identity");
  assert.deepEqual(earth.generator.params, { ...writeParams({ docsPerPayloadBlock: 1, hasFreqs: false }), tile: 5 });
});

/** The documents a term names. */
async function docsOf(index, term) {
  const entry = await index.exact(term);
  return entry ? (await index.postingsSpan([entry]))[0].docs : [];
}

test("a tile is a document, with a padded term if it has a value and nothing if not", async () => {
  const index = await indexOf(JAPAN);
  // 3 by 3 tiles; r0c0 has no value, its overlap included.
  assert.equal(index.numDocs, 9);
  const [empty, full] = await index.payloadBytes([0, 1]);
  assert.equal(empty.length, 0);
  assert.ok(full.length > 0);
  assert.equal(await index.exact("r0c0"), null);
  assert.deepEqual(await docsOf(index, "r2c1"), [7]);
  // 11 columns of tiles of 1: numbers to 10, padded to two digits.
  const wide = await indexOf({ ...JAPAN, tile: 1 });
  assert.deepEqual(await docsOf(wide, "r08c10"), [8 * 11 + 10]);
  const tiles = new GridTiles(index);
  const t = await tiles.tile(0, 0);
  assert.deepEqual(t, { x0: 0, y0: 0, width: 5, height: 5, values: null });
  // The last tile: its rest, 3 by 1, with no overlap past the grid's edge.
  const corner = await tiles.tile(2, 2);
  assert.deepEqual([corner.x0, corner.y0, corner.width, corner.height], [8, 8, 3, 1]);
  assert.deepEqual([...corner.values], [...JAPAN.values.slice(8 * 11 + 8)]);
  // Where the grid wraps, the last tile's overlap is column 0.
  const earth = new GridTiles(await indexOf(EARTH));
  const seam = await earth.tile(0, 2);
  assert.deepEqual([seam.width, seam.height], [3, 6]);
  assert.equal(seam.values[2], EARTH.values[0]);
  await assert.rejects(tiles.tile(3, 0), GridError);
  await assert.rejects(tiles.tile(0, -1), GridError);
});

test("a value reads one tile, and a tile held reads nothing", async () => {
  const source = counted(await writeGrid(EARTH));
  const tiles = await GridTiles.open(source);
  source.reads = 0;
  assert.ok(Number.isFinite(await tiles.value(15, -75)));
  assert.equal(source.reads, 1);
  await tiles.value(20, -70);
  await tiles.at(1, 1);
  assert.equal(source.reads, 1);
  // Across the seam, the last tile, which holds column 0 as its overlap.
  await tiles.value(355, -75);
  assert.equal(source.reads, 2);
  // Off the grid, nothing.
  const japan = counted(await writeGrid(JAPAN));
  const flat = await GridTiles.open(japan);
  japan.reads = 0;
  assert.ok(Number.isNaN(await flat.value(0, 0)));
  assert.equal(japan.reads, 0);
  // Values asked for at once read their tile once.
  await Promise.all([flat.value(120.6, 15.4), flat.value(120.61, 15.41), flat.at(5, 5)]);
  assert.equal(japan.reads, 1);
  flat.clearTiles();
  await flat.at(5, 5);
  assert.equal(japan.reads, 2);
});

test("a tile whose read failed is read again by the next value", async () => {
  const bytes = await writeGrid(EARTH);
  const source = counted(bytes);
  const tiles = await GridTiles.open(source);
  let fail = true;
  const read = source.read;
  source.read = (offset, length) => {
    if (fail) throw new Error("the network is down");
    return read(offset, length);
  };
  await assert.rejects(tiles.value(15, -75), /network is down/);
  fail = false;
  source.reads = 0;
  assert.equal(await tiles.value(15, -75), wholeValue(EARTH, 15, -75));
  assert.equal(source.reads, 1);
});

test("a tile dropped from those held while it is read still answers who asked", async () => {
  const input = { ...JAPAN, values: grid(80, 80, 3), xNum: 80, yNum: 80, tile: 8 };
  const tiles = await gridOf(input);
  // One tile more than are held, asked for at once: the first is dropped
  // before its read ends.
  const points = Array.from({ length: TILES_KEPT + 1 }, (_, k) => [8 * (k % 10), 8 * Math.floor(k / 10)]);
  const got = await Promise.all(points.map(([x, y]) => tiles.at(x, y)));
  assert.deepEqual(got, points.map(([x, y]) => input.values[y * 80 + x]));
});

test("tiles held are bounded, the least recently used dropped first", async () => {
  const input = { ...JAPAN, values: grid(80, 80, 3), xNum: 80, yNum: 80, tile: 8 };
  const source = counted(await writeGrid(input));
  const tiles = await GridTiles.open(source);
  source.reads = 0;
  for (let k = 0; k < TILES_KEPT; k++) await tiles.at(8 * (k % 10), 8 * Math.floor(k / 10));
  assert.equal(source.reads, TILES_KEPT);
  await tiles.at(0, 0); // the first, used again, is kept
  await tiles.at(79, 79); // and one more drops the second
  assert.equal(source.reads, TILES_KEPT + 1);
  await tiles.at(0, 0);
  assert.equal(source.reads, TILES_KEPT + 1);
  await tiles.at(8, 0);
  assert.equal(source.reads, TILES_KEPT + 2);
});

test("a tile larger than the grid is one tile of all of it", async () => {
  const input = { ...JAPAN, tile: 64 };
  const tiles = await gridOf(input);
  assert.equal(tiles.index.numDocs, 1);
  for (const [lng, lat] of points(input)) assert.ok(same(await tiles.value(lng, lat), wholeValue(input, lng, lat)));
});

test("a tile's encoding round-trips, and a payload not in it is refused", () => {
  const values = [NODATA, -5, 2 ** 31 - 1, -(2 ** 31), 0, 7];
  assert.deepEqual([...decodeTile(encodeTile(values, 3, 2, NODATA), 3, 2, NODATA)], values);
  const bytes = encodeTile(values, 3, 2, NODATA);
  assert.throws(() => decodeTile(bytes.subarray(0, bytes.length - 1), 3, 2, NODATA), GridError);
  assert.throws(() => decodeTile(Uint8Array.from([...bytes, 0]), 3, 2, NODATA), GridError);
  assert.throws(() => decodeTile(new Uint8Array(5), 3, 2, NODATA), /shorter/);
  assert.throws(() => decodeTile(new Uint8Array(12).fill(0xff), 1, 1, NODATA), GridError);
  // A point past 32 bits: 2^31 - 1, then a difference of +1 from it (zigzag
  // 2), its left.
  const first = encodeTile([2 ** 31 - 1], 1, 1, 0);
  assert.throws(() => decodeTile(Uint8Array.from([...first, 2]), 2, 1, 0), /32-bit/);
  // Nothing written that would not read back.
  for (const bad of [[Infinity], [NaN], [0.5], [2 ** 31], [-(2 ** 31) - 1]]) {
    assert.throws(() => encodeTile(bad, 1, 1, NODATA), /32-bit/);
  }
  assert.throws(() => encodeTile([1, 2, 3], 2, 2, NODATA), /width by height/);
  assert.throws(() => encodeTile([1], 1, 1, 2 ** 40), /nodata/);
  assert.throws(() => encodeTile([], 0, 0, NODATA), /a point a side/);
});

/** A file of one document with the given profile parameters. */
async function custom(params, { id = PROFILE, docs = 1, ints = false, noPayload = false } = {}) {
  const builder = new MokujiBuilder({ docsPerPayloadBlock: 1, ...(ints ? { ints: { valuesPerDoc: 1, scaleExponent: 0 } } : {}) });
  for (let i = 0; i < docs; i++) {
    if (ints) builder.addDocumentValues([1]);
    else builder.addDocument(encodeTile([1], 1, 1, NODATA));
  }
  builder.addPosting("r0c0", 0);
  // A parameter given as undefined is left out.
  const given = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined));
  const bytes = await builder.finish(encodeMetadata({ ...SOURCE, tokenizerId: "identity", profile: { id, params: given } }));
  // The writer always sets has-payload, bit 1 of the flags; a file of
  // another writer might not.
  if (noPayload) bytes[10] &= ~2;
  return MokujiIndex.open(new Blob([bytes]));
}

const PARAMS = {
  "x-num": "1", "y-num": "1", "x-denom": "1", "y-denom": "1", "x-min": "0.0", "y-min": "0.0",
  scale: "0", tile: "4", overlap: "1", nodata: "9990000", encoding: "planar-zigzag-varint",
};

test("a file it cannot read is refused, saying why", async () => {
  assert.deepEqual(paramsOf(await custom(PARAMS)), {
    xMin: 0, yMin: 0, xDenom: 1, yDenom: 1, xNum: 1, yNum: 1, tile: 4, overlap: 1, nodata: 9990000,
    encoding: "planar-zigzag-varint", wrap: false, scale: 0,
  });
  assert.equal(await new GridTiles(await custom(PARAMS)).at(0, 0), 1);
  // CBOR numbers, where they can be.
  const numbers = { ...PARAMS, "x-num": 1, "y-num": 1, scale: 0, tile: 4, overlap: 1, nodata: 9990000, "wrap-x": 0 };
  assert.equal(await new GridTiles(await custom(numbers)).at(0, 0), 1);
  const refuses = async (index, pattern) =>
    assert.throws(() => new GridTiles(index), (e) => e instanceof GridError && pattern.test(e.message));
  await refuses(await custom(PARAMS, { id: "x-other" }), /x-other, not x-grid-tiles/);
  await refuses(await MokujiIndex.open(new Blob([await (async () => {
    const b = new MokujiBuilder();
    b.addPosting("a", b.addDocument("a"));
    return b.finish(encodeMetadata({ ...SOURCE, tokenizerId: "identity" }));
  })()])), /no profile/);
  await refuses(await custom({ ...PARAMS, encoding: "planar-zigzag-varint-2" }), /encoded as "planar-zigzag-varint-2"/);
  await refuses(await custom({ ...PARAMS, encoding: undefined }), /encoded as null/);
  await refuses(await custom({ ...PARAMS, overlap: "2" }), /overlap by "2", not 1/);
  await refuses(await custom({ ...PARAMS, overlap: 0 }), /overlap by 0/);
  await refuses(await custom({ ...PARAMS, "scale-factor": "1", "add-offset": "0" }), /neither or both/);
  await refuses(await custom({ ...PARAMS, scale: undefined }), /neither or both/);
  await refuses(await custom({ ...PARAMS, scale: undefined, "scale-factor": "1" }), /add-offset/);
  await refuses(await custom({ ...PARAMS, "x-num": "0" }), /x-num/);
  await refuses(await custom({ ...PARAMS, "x-num": "1.5" }), /x-num/);
  await refuses(await custom({ ...PARAMS, "x-denom": "-1" }), /x-denom/);
  await refuses(await custom({ ...PARAMS, "x-min": "0x10" }), /x-min/);
  await refuses(await custom({ ...PARAMS, "x-min": "" }), /x-min/);
  await refuses(await custom({ ...PARAMS, "y-min": "Infinity" }), /y-min/);
  await refuses(await custom({ ...PARAMS, "wrap-x": "2" }), /wrap-x/);
  await refuses(await custom({ ...PARAMS, "wrap-x": "1" }), /wrap-x, where x-num \/ x-denom is not 360/);
  assert.equal(paramsOf(await custom({ ...PARAMS, "wrap-x": "1", "x-denom": "0.002777777777777778" })).wrap, true);
  await refuses(await custom({ ...PARAMS, tile: undefined }), /tile/);
  await refuses(await custom({ ...PARAMS, nodata: "0.5" }), /nodata/);
  await refuses(await custom({ ...PARAMS, nodata: String(2 ** 31) }), /nodata/);
  await refuses(await custom({ ...PARAMS, scale: "21" }), /scale/);
  await refuses(await custom({ ...PARAMS, scale: "-21" }), /scale/);
  await refuses(await custom(PARAMS, { noPayload: true }), /no payload/);
  await refuses(await custom(PARAMS, { docs: 2 }), /2 documents, not one for each of 1 tiles/);
  await assert.rejects(new GridTiles(await custom(PARAMS, { ints: true })).at(0, 0), (e) => e instanceof GridError && /integers/.test(e.message));
});

test("a grid it cannot write is refused, saying why", async () => {
  const refuses = (change, pattern) => assert.rejects(writeGrid({ ...JAPAN, ...change }), (e) => e instanceof GridError && pattern.test(e.message));
  await refuses({ values: JAPAN.values.slice(1) }, /x-num by y-num/);
  await refuses({ values: Array.from(JAPAN.values, (v, i) => (i ? v : 2 ** 31)) }, /32-bit/);
  await refuses({ values: Array.from(JAPAN.values, (v, i) => (i ? v : 0.5)) }, /32-bit/);
  await refuses({ values: new Int32Array(JAPAN.values.length).fill(NODATA) }, /no value/);
  await refuses({ tile: 0 }, /tile/);
  await refuses({ xDenom: 0 }, /x-denom/);
  await refuses({ xMin: NaN }, /x-min/);
  await refuses({ scaleFactor: "1", addOffset: "0" }, /either scale/);
  await refuses({ scale: undefined }, /either scale/);
  await refuses({ scale: 0.5 }, /scale/);
  await refuses({ scale: 21 }, /scale/);
  await refuses({ wrap: true }, /round the Earth/);
  await refuses({ scale: undefined, scaleFactor: "0x1", addOffset: "0" }, /scale-factor/);
  await refuses({ scale: undefined, scaleFactor: 1 }, /add-offset/);
});
