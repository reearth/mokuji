import assert from "node:assert/strict";
import { test } from "node:test";
import { MokujiBuilder, MokujiIndex, encodeMetadata, geohash } from "../dist/index.js";
import { RoutingError, RoutingGraph, RoutingHierarchy, metres, paramsOf, writeGraph, writeHierarchy } from "../dist/routing/index.js";

const SOURCE = { sources: [{ contentHash: "sha2-256:" + "0".repeat(64) }] };

/** A grid of streets, `size` by `size` points 0.003° apart near Tokyo, both
 * ways at level 2 (30 km/h), with row 5 a main road at level 1 (60 km/h) and
 * column 5 a trunk road at level 0 (90 km/h), each the only edge between its
 * two points; with `every`, every such row and column from 5 on. Costs are
 * tenths of a second, rounded up. */
function grid(size = 12, every = 0) {
  const trunk = (x) => x === 5 || (every > 0 && x % every === 5);
  const points = [];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) points.push([139.7 + x * 0.003, 35.65 + y * 0.003]);
  const at = (x, y) => y * size + x;
  const edges = [];
  const road = (a, b, kmh, level, extra) => {
    const ds = Math.ceil((metres(points[a], points[b]) / (kmh / 3.6)) * 10);
    edges.push({ from: a, to: b, cost: ds, level, ...(extra ? { extra } : {}) }, { from: b, to: a, cost: ds, level, ...(extra ? { extra } : {}) });
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (x + 1 < size) road(at(x, y), at(x + 1, y), trunk(y) ? 60 : 30, trunk(y) ? 1 : 2);
      if (y + 1 < size) road(at(x, y), at(x, y + 1), trunk(x) ? 90 : 30, trunk(x) ? 0 : 2);
    }
  }
  return { points, edges, at };
}

/** The cheapest cost from `a` to `b` over the edges, by Dijkstra in memory. */
function cheapest(points, edges, a, b) {
  const out = points.map(() => []);
  for (const e of edges) out[e.from].push(e);
  const best = new Map([[a, 0]]);
  const done = new Set();
  for (;;) {
    let v = -1;
    for (const [k, g] of best) if (!done.has(k) && (v < 0 || g < best.get(v))) v = k;
    if (v < 0) return null;
    if (v === b) return best.get(v);
    done.add(v);
    for (const e of out[v]) if (best.get(v) + e.cost < (best.get(e.to) ?? Infinity)) best.set(e.to, best.get(v) + e.cost);
  }
}

/** A point as the file writes it, in millionths of a degree. */
const written = ([lon, lat]) => [Math.round(lon * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6];

async function open(bytes) {
  return RoutingGraph.open(new Blob([bytes]));
}

test("a route costs what the cheapest path over the edges does", async () => {
  const { points, edges, at } = grid();
  const file = await writeGraph({ points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE });
  for (const [a, b] of [
    [at(0, 0), at(11, 11)],
    [at(1, 9), at(10, 2)],
    [at(5, 5), at(5, 6)],
    [at(3, 3), at(3, 3)],
  ]) {
    const graph = await open(file);
    const route = await graph.route(points[a], points[b]);
    assert.equal(route.found, true);
    assert.equal(route.cost, cheapest(points, edges, a, b));
    assert.deepEqual(route.line[0], written(points[a]));
    assert.deepEqual(route.line.at(-1), written(points[b]));
    // Snapped to the vertex itself, within the rounding to millionths.
    assert.ok(route.snapped.every((m) => m < 0.1));
  }
});

test("the writer records the parameters, and the most cost-per-km the edges allow", async () => {
  const { points, edges } = grid();
  const index = await MokujiIndex.open(new Blob([await writeGraph({ points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE })]));
  const params = paramsOf(index);
  assert.equal(index.profile.id, "graph-cells");
  assert.deepEqual(params.precisions, [4, 5, 6]);
  assert.equal(params.localBits, 20);
  assert.equal(params.vertexWidth, 2);
  assert.equal(params.edgeWidth, 3);
  assert.equal(params.cost, "ds");
  // The least cost a kilometre of any edge, rounded down: 90 km/h is 400
  // tenths of a second a kilometre, and rounding each cost up only adds.
  const least = Math.min(...edges.map((e) => (e.cost * 1000) / metres(written(points[e.from]), written(points[e.to]))));
  assert.equal(params.costPerKm, Math.floor(least * (1 - 1e-9)));
  assert.ok(params.costPerKm >= 400 && params.costPerKm < 410, String(params.costPerKm));
  assert.equal(index.tokenizerId, "identity");
  // Each level is a run of documents in term order, starting where it says:
  // one geohash-4 cell holds the trunk road, two geohash-5 cells the main
  // road, and the streets span the rest.
  assert.deepEqual(params.levelStarts, [0, 1, 3]);
  const graph = new RoutingGraph(index);
  for (const level of [0, 1, 2]) {
    const docs = await graph.cellsAround(points[5 * 12 + 5], level);
    assert.ok(docs.length > 0);
    assert.ok(docs.every((d) => graph.levelOf(d) === level));
  }
  for (const e of edges) {
    assert.ok(e.cost >= (metres(points[e.from], points[e.to]) / 1000) * params.costPerKm);
  }
});

test("without cost-per-km the search is Dijkstra, and finds the same cost", async () => {
  const { points, edges, at } = grid();
  const free = [...edges, { from: at(0, 0), to: at(0, 1), cost: 0, level: 2 }];
  const file = await writeGraph({ points, edges: free, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE });
  const graph = await open(file);
  assert.equal(graph.params.costPerKm, null);
  const route = await graph.route(points[at(0, 0)], points[at(11, 11)]);
  assert.equal(route.cost, cheapest(points, free, at(0, 0), at(11, 11)));
});

test("a finite radius keeps a level's edges near the ends, and can cost more", async () => {
  // Row 0 from end to end is 5.7 km of streets; with streets only within
  // 2 km of an end, the route climbs 1.7 km to the main road on row 5.
  const { points, edges, at } = grid(20);
  const file = await writeGraph({ points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE });
  const everywhere = await (await open(file)).route(points[at(0, 0)], points[at(19, 0)]);
  const near = await (await open(file)).route(points[at(0, 0)], points[at(19, 0)], { radius: [Infinity, Infinity, 2000] });
  assert.equal(everywhere.cost, cheapest(points, edges, at(0, 0), at(19, 0)));
  assert.ok(everywhere.line.every(([, lat]) => lat === written(points[0])[1]));
  assert.equal(near.found, true);
  assert.ok(near.cost > everywhere.cost);
  assert.ok(near.line.some(([, lat]) => lat === written(points[at(0, 5)])[1]));
  assert.ok(near.cellsRead < everywhere.cellsRead);
});

test("an application's numbers past the profile's are ignored", async () => {
  const { points, edges, at } = grid();
  const extra = edges.map((e) => ({ ...e, extra: [7, -1] }));
  const file = await writeGraph({ points, vertexExtra: points.map(() => [1]), edges: extra, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE });
  const graph = await open(file);
  assert.equal(graph.params.vertexWidth, 3);
  assert.equal(graph.params.edgeWidth, 5);
  const route = await graph.route(points[at(2, 1)], points[at(9, 10)]);
  assert.equal(route.cost, cheapest(points, edges, at(2, 1), at(9, 10)));
});

test("a search reads a cell at most once, by document ID", async () => {
  const { points, edges, at } = grid();
  const graph = await open(await writeGraph({ points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE }));
  graph.index.resetStats();
  const route = await graph.route(points[at(0, 0)], points[at(11, 11)]);
  // The dictionary is held, so the ends are found without a read, and each
  // cell is a block of its own (SPEC.md §4, payload by document ID).
  assert.ok(graph.index.stats.requests <= route.cellsRead, JSON.stringify(graph.index.stats));
  const again = await graph.route(points[at(0, 0)], points[at(11, 11)]);
  assert.equal(again.rounds, route.rounds);
  assert.equal(again.cost, route.cost);
});

/** A file of one cell with this payload and these parameters. */
async function oneCell(payload, params, profile = "graph-cells") {
  const builder = new MokujiBuilder({ docsPerPayloadBlock: 1 });
  builder.addDocument(payload);
  builder.addPosting("0xn76", 0);
  return builder.finish(encodeMetadata({ ...SOURCE, tokenizerId: "identity", profile: { id: profile, params } }));
}

const PARAMS = { precisions: [5], "level-starts": [0], "local-bits": 20, "vertex-width": 2, "edge-width": 3, cost: "ds" };

test("a file of another profile, or with parameters it cannot use, is refused", async () => {
  const payload = JSON.stringify({ n: [139700000, 35650000], e: [], u: [], r: [] });
  await assert.rejects(open(await oneCell(payload, PARAMS, "geohash-cover")), RoutingError);
  for (const bad of [
    { precisions: [13] },
    { "level-starts": [1] },
    { "level-starts": [0, 0] },
    { "local-bits": 0 },
    { "edge-width": 2 },
    { cost: "s" },
  ]) {
    await assert.rejects(open(await oneCell(payload, { ...PARAMS, ...bad })), RoutingError, JSON.stringify(bad));
  }
  // A parameter it does not know is ignored; a cost-per-km not a uint, as if not given.
  const graph = await open(await oneCell(payload, { ...PARAMS, later: 1, "cost-per-km": "fast" }));
  assert.equal(graph.params.costPerKm, null);
});

test("a cell not in the profile's form is an error, not a road left out", async () => {
  for (const payload of ["{", "[]", JSON.stringify({ n: [1], e: [], u: [], r: [] }), JSON.stringify({ n: [1, 2], e: [5, 0, 1], u: [], r: [] }), JSON.stringify({ n: [1, 2], e: [], r: [] })]) {
    const graph = await open(await oneCell(payload, PARAMS));
    await assert.rejects(graph.load([0]), RoutingError, payload);
  }
});

test("the writer refuses what it cannot write", async () => {
  const { points, edges } = grid(3);
  await assert.rejects(writeGraph({ points, edges: [], precisions: [6], cost: "ds", metadata: SOURCE }), RoutingError);
  await assert.rejects(writeGraph({ points, edges, precisions: [6], cost: "ds", metadata: SOURCE }), RoutingError); // the streets are level 2
  await assert.rejects(writeGraph({ points, edges: edges.map((e) => ({ ...e, level: 0 })), precisions: [6], cost: "s", metadata: SOURCE }), RoutingError);
  await assert.rejects(writeGraph({ points, edges: [{ from: 0, to: 1, cost: -1, level: 0 }], precisions: [6], cost: "ds", metadata: SOURCE }), RoutingError);
  await assert.rejects(writeGraph({ points, edges: [{ from: 0, to: 9, cost: 1, level: 0 }], precisions: [6], cost: "ds", metadata: SOURCE }), RoutingError);
  await assert.rejects(writeGraph({ points, edges: edges.map((e) => ({ ...e, level: 0 })), precisions: [6], cost: "ds", localBits: 1, metadata: SOURCE }), RoutingError);
});

test("an end is snapped at the levels asked, and a radius is measured from where it was snapped", async () => {
  const { points, edges, at } = grid();
  const file = await writeGraph({ points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE });
  // The crossing of the trunk road and the main road has no street.
  const crossing = points[at(5, 5)];
  const all = await (await open(file)).route(crossing, points[at(5, 6)]);
  assert.ok(all.snapped[0] < 0.1);
  const streets = await (await open(file)).route(crossing, points[at(5, 6)], { snapLevels: [2] });
  assert.ok(streets.snapped[0] > 250); // the next street vertex, 0.003° along
  await assert.rejects((await open(file)).route(crossing, crossing, { snapLevels: [3] }), RangeError);
  // 200 m off the street at the corner, with streets followed only 100 m
  // from an end: the end's own vertex is still followed.
  const off = [points[0][0] - 0.0022, points[0][1]];
  const route = await (await open(file)).route(off, points[at(1, 0)], { radius: [Infinity, Infinity, 100] });
  assert.equal(route.found, true);
  assert.ok(route.snapped[0] > 150);
  assert.equal(route.cost, cheapest(points, edges, at(0, 0), at(1, 0)));
});

test("a search gives up past maxCells, and reads only what the edges reach without prefetch", async () => {
  const { points, edges, at } = grid();
  const file = await writeGraph({ points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE });
  const gaveUp = await (await open(file)).route(points[at(0, 0)], points[at(11, 11)], { maxCells: 1 });
  assert.equal(gaveUp.found, false);
  assert.match(gaveUp.reason, /gave up/);
  const ahead = await (await open(file)).route(points[at(0, 0)], points[at(11, 11)]);
  const reached = await (await open(file)).route(points[at(0, 0)], points[at(11, 11)], { prefetch: false });
  assert.equal(reached.cost, ahead.cost);
  assert.ok(reached.rounds >= ahead.rounds);
  await assert.rejects((await open(file)).route(points[0], points[1], { radius: [NaN] }), RangeError);
  await assert.rejects((await open(file)).route([200, 0], points[1]), RangeError);
});

test("cells whose postings are stored, not implied, are found all the same", async () => {
  // A term before the cells takes the first term ID, so no cell's postings
  // can be implied by its own (SPEC.md 5.3.4): the writer stores them.
  const payload = (n, e, r) => JSON.stringify({ n, e, u: [], r });
  const builder = new MokujiBuilder({ docsPerPayloadBlock: 1 });
  const [p, q] = [[139.7, 35.65], [139.71, 35.65]];
  const [cp, cq] = [p, q].map(([lon, lat]) => `0${geohash(lat, lon, 6)}`);
  assert.ok(cp < cq);
  builder.addDocument(payload([139700000, 35650000], [0, 2 ** 20, 10], []));
  builder.addDocument(payload([139710000, 35650000], [], []));
  builder.addPosting("!", 0);
  builder.addPosting("!", 1);
  builder.addPosting(cp, 0);
  builder.addPosting(cq, 1);
  const file = await builder.finish(encodeMetadata({ ...SOURCE, tokenizerId: "identity", profile: { id: "graph-cells", params: { ...PARAMS, precisions: [6] } } }));
  const graph = await open(file);
  const route = await graph.route(p, q);
  assert.equal(route.found, true);
  assert.equal(route.cost, 10);
});

test("a key or document past the file, or at another level, is an error", async () => {
  const two = { ...PARAMS, precisions: [5, 6], "level-starts": [0, 1] };
  async function twoCells(first) {
    const builder = new MokujiBuilder({ docsPerPayloadBlock: 1 });
    builder.addDocument(first);
    builder.addDocument(JSON.stringify({ n: [139700000, 35650000], e: [], u: [], r: [] }));
    builder.addPosting("0xn76g", 0);
    builder.addPosting("1xn76gw", 1);
    return builder.finish(encodeMetadata({ ...SOURCE, tokenizerId: "identity", profile: { id: "graph-cells", params: two } }));
  }
  for (const first of [
    { n: [139700000, 35650000], e: [0, 2 ** 20, 1], u: [], r: [] }, // an edge to level 1
    { n: [139700000, 35650000], e: [0, 5 * 2 ** 20, 1], u: [], r: [] }, // past the file
    { n: [139700000, 35650000], e: [], u: [0, 0], r: [] }, // "another level" at its own
    { n: [139700000, 35650000], e: [], u: [], r: [1] }, // a cell around it at another level
  ]) {
    const graph = await open(await twoCells(JSON.stringify(first)));
    await assert.rejects(graph.load([0]), RoutingError, JSON.stringify(first));
  }
  const graph = await open(await twoCells(JSON.stringify({ n: [139700000, 35650000], e: [], u: [], r: [] })));
  await assert.rejects(graph.load([7]), RoutingError);
});

/** Every key of the network, by vertex: what a path's keys are checked against. */
async function keysByVertex(file, points) {
  const graph = await open(file);
  const byKey = new Map();
  for (let doc = 0; doc < graph.index.numDocs; doc++) {
    await graph.load([doc]);
    const cell = graph.cells.get(doc);
    for (let i = 0; i * graph.params.vertexWidth < cell.n.length; i++) {
      const point = [cell.n[i * graph.params.vertexWidth] / 1e6, cell.n[i * graph.params.vertexWidth + 1] / 1e6];
      const v = points.findIndex((q) => written(q)[0] === point[0] && written(q)[1] === point[1]);
      byKey.set(doc * graph.unit + i, v);
    }
  }
  return byKey;
}

test("a route through a hierarchy costs what the search without it finds", async () => {
  const { points, edges, at } = grid(20);
  const input = { points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
  const file = await writeGraph(input);
  const byKey = await keysByVertex(file, points);
  const isEdge = (a, b) => edges.some((e) => e.from === a && e.to === b);
  for (const [levels, radius] of [
    // The goal corner is 3.8 km from the trunk road and 4.7 km from the main
    // road: the radii reach them.
    [2, [Infinity, Infinity, 4000]],
    [1, [Infinity, 5000, 4000]],
    [3, []],
  ]) {
    const ch = await writeHierarchy(input, file, { levels, core: 4 });
    for (const [a, b] of [
      [at(0, 0), at(19, 19)],
      [at(2, 17), at(18, 1)],
      [at(5, 5), at(5, 6)],
      [at(4, 4), at(4, 4)],
    ]) {
      const plain = await (await open(file)).route(points[a], points[b], { radius });
      assert.equal(plain.found, true);
      const graph = await open(file);
      const hierarchy = await RoutingHierarchy.open(new Blob([ch]), graph);
      const route = await hierarchy.route(points[a], points[b], { radius });
      assert.equal(route.found, true, `${levels} ${a} ${b}`);
      assert.equal(route.cost, plain.cost, `${levels} ${a} ${b}`);
      if (levels === 3) assert.equal(route.cost, cheapest(points, edges, a, b));
      assert.deepEqual(route.line[0], written(points[a]));
      assert.deepEqual(route.line.at(-1), written(points[b]));
      // The path is the network's: each key to the next by one of its edges,
      // or the same vertex at another level.
      const vs = route.keys.map((k) => byKey.get(k));
      for (let i = 1; i < vs.length; i++) assert.ok(vs[i] === vs[i - 1] || isEdge(vs[i - 1], vs[i]), `${vs[i - 1]} → ${vs[i]}`);
      assert.equal(vs[0], a);
      assert.equal(vs.at(-1), b);
    }
  }
});

test("over every level, a hierarchy is searched without reading the network", async () => {
  const { points, edges, at } = grid(20);
  const input = { points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
  const file = await writeGraph(input);
  const ch = await writeHierarchy(input, file, { levels: 3, core: 4 });
  // Ends off the grid, so that snapping has a choice to make.
  const [from, to] = [[points[at(0, 0)][0] + 0.0011, points[at(0, 0)][1] + 0.0004], [points[at(19, 19)][0] - 0.0013, points[at(19, 19)][1] - 0.0002]];
  const plain = await open(file);
  const expected = await plain.route(from, to);
  const graph = await open(file);
  const hierarchy = await RoutingHierarchy.open(new Blob([ch]), graph);
  const route = await hierarchy.route(from, to);
  assert.equal(route.found, true);
  assert.equal(route.cost, expected.cost);
  // Snapped to vertices as far away as the network's own snap finds.
  assert.deepEqual(route.snapped, expected.snapped);
  assert.equal(graph.cells.size, 0);
  // Snapping to some levels only is the network's to do: it reads the cells
  // around the ends, and nothing after.
  const some = await open(file);
  const found = await (await RoutingHierarchy.open(new Blob([ch]), some)).route(from, to, { snapLevels: [2] });
  assert.equal(found.found, true);
  const snapped = await open(file);
  await snapped.snap(from, to, { snapLevels: [2] });
  assert.equal(some.cells.size, snapped.cells.size);
});

test("a hierarchy not bound to the network, or a search without a radius below it, is refused", async () => {
  const { points, edges } = grid(12);
  const input = { points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
  const file = await writeGraph(input);
  const ch = await writeHierarchy(input, file, { levels: 2, core: 4 });
  const other = await writeGraph({ ...input, metadata: { ...SOURCE, generation: 2 } });
  await assert.rejects(RoutingHierarchy.open(new Blob([ch]), await open(other)), RoutingError);
  await assert.rejects(RoutingHierarchy.open(new Blob([file]), await open(file)), RoutingError);
  const hierarchy = await RoutingHierarchy.open(new Blob([ch]), await open(file));
  await assert.rejects(hierarchy.route(points[0], points[1]), RangeError);
  await assert.rejects(writeHierarchy(input, file, { levels: 4 }), RoutingError);
  await assert.rejects(writeHierarchy(input, file, { core: -1 }), RoutingError);
  await assert.rejects(writeHierarchy(input, file, { core: Number.NaN }), RoutingError);
  // A network written from other costs is not this input's.
  const dearer = await writeGraph({ ...input, edges: edges.map((e, i) => (i === 0 ? { ...e, cost: e.cost + 1 } : e)) });
  await assert.rejects(writeHierarchy(input, dearer), RoutingError);
  // The hierarchy follows its levels everywhere: a radius for one is refused.
  await assert.rejects(hierarchy.route(points[0], points[1], { radius: [Infinity, 500, 4000] }), RangeError);
  await assert.rejects(writeHierarchy({ ...input, precisions: [4, 5, 7] }, file), RoutingError);
});

/** The cost of a path of vertices, each step by the cheapest edge between them. */
function costOf(vs, edges) {
  let sum = 0;
  for (let i = 1; i < vs.length; i++) {
    if (vs[i] === vs[i - 1]) continue;
    sum += Math.min(...edges.filter((e) => e.from === vs[i - 1] && e.to === vs[i]).map((e) => e.cost));
  }
  return sum;
}

test("through a hierarchy with real shortcuts, a route leaves and comes back to its levels as the search without it does", async () => {
  // Trunk roads every sixth column and main roads every sixth row: the upper
  // levels are a network of their own, and streets only near the ends.
  const { points, edges, at } = grid(24, 6);
  const input = { points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
  const file = await writeGraph(input);
  const byKey = await keysByVertex(file, points);
  const ch = await writeHierarchy(input, file, { levels: 2, core: 6 });
  const radius = [Infinity, Infinity, 1500];
  for (const [a, b] of [
    [at(0, 0), at(23, 23)],
    [at(1, 22), at(22, 2)],
    [at(3, 0), at(20, 0)],
    [at(7, 7), at(16, 9)],
  ]) {
    const plain = await (await open(file)).route(points[a], points[b], { radius });
    const hierarchy = await RoutingHierarchy.open(new Blob([ch]), await open(file));
    const route = await hierarchy.route(points[a], points[b], { radius });
    assert.equal(plain.found, true);
    assert.equal(route.cost, plain.cost, `${a} → ${b}`);
    // The edges unpacked add up to the cost found.
    assert.equal(costOf(route.keys.map((k) => byKey.get(k)), edges), route.cost);
  }
});

test("a shortcut unpacked into itself is an error, not a loop", async () => {
  const points = [[139.7, 35.65], [139.71, 35.65]];
  const edges = [{ from: 0, to: 1, cost: 100, level: 0 }, { from: 1, to: 0, cost: 100, level: 0 }];
  const file = await writeGraph({ points, edges, precisions: [6], cost: "ds", metadata: SOURCE });
  const graph = await open(file);
  const [a, b] = await graph.snap(points[0], points[1], {});
  const network = await MokujiIndex.open(new Blob([file]));
  const builder = new MokujiBuilder({ docsPerPayloadBlock: 1 });
  const p = (q) => [Math.round(q[0] * 1e6), Math.round(q[1] * 1e6), 0];
  builder.addDocument(JSON.stringify({ k: [a.key, b.key], p: [...p(points[0]), ...p(points[1])], w: 1, e: [0, 2, b.key, 100, 5, 0], u: [] }));
  builder.addDocument(JSON.stringify({ s: [5, 5, 5, 1], o: [] }));
  builder.addPosting("top", 0);
  const ch = await builder.finish(encodeMetadata({
    sources: [{ contentHash: SOURCE.sources[0].contentHash, bound: { digest: network.digest, length: file.length } }],
    tokenizerId: "identity",
    profile: { id: "graph-ch", params: { levels: 1, precision: 5, "unpack-start": 1, "vertex-width": 3, "edge-width": 6, "original-width": 7 } },
  }));
  const hierarchy = await RoutingHierarchy.open(new Blob([ch]), graph);
  await assert.rejects(hierarchy.route(points[0], points[1]), RoutingError);
});

test("over every level, an end with no vertex in the hierarchy's cells around it snaps in the network", async () => {
  // Two places 3 km apart; level 0 in geohash-4 cells, the hierarchy's in
  // geohash-6, so that a point 4 km off has no vertex in the cells around it
  // in the hierarchy, and does in the network's.
  const points = [[139.7, 35.65], [139.733, 35.65]];
  const edges = [{ from: 0, to: 1, cost: 300, level: 0 }, { from: 1, to: 0, cost: 300, level: 0 }];
  const input = { points, edges, precisions: [4], cost: "ds", metadata: SOURCE };
  const file = await writeGraph(input);
  const ch = await writeHierarchy(input, file, { levels: 1, precision: 6, core: 0 });
  const far = [139.7, 35.686];
  const expected = await (await open(file)).route(far, points[1]);
  assert.equal(expected.found, true);
  const graph = await open(file);
  const route = await (await RoutingHierarchy.open(new Blob([ch]), graph)).route(far, points[1]);
  assert.equal(route.found, true);
  assert.equal(route.cost, expected.cost);
  assert.deepEqual(route.snapped, expected.snapped);
  assert.ok(graph.cells.size > 0);
});

/** The cheapest cost from `a` to `b` where a car may not turn round, nor make
 * the turns in `banned` ("prev,via,next" by vertex), by Dijkstra in memory
 * over the states (vertex it came from, vertex). */
function cheapestWithTurns(points, edges, a, b, banned) {
  const out = points.map(() => []);
  for (const e of edges) out[e.from].push(e);
  const best = new Map([[`-1,${a}`, 0]]);
  const done = new Set();
  for (;;) {
    let s = null;
    for (const [k, g] of best) if (!done.has(k) && (s === null || g < best.get(s))) s = k;
    if (s === null) return null;
    const [prev, v] = s.split(",").map(Number);
    if (v === b) return best.get(s);
    done.add(s);
    for (const e of out[v]) {
      if (e.to === prev || banned.has(`${prev},${v},${e.to}`)) continue;
      const t = `${v},${e.to}`;
      if (best.get(s) + e.cost < (best.get(t) ?? Infinity)) best.set(t, best.get(s) + e.cost);
    }
  }
}

/** Rules for cheapestWithTurns' question, over keys (or a hierarchy's
 * names, which are keys) as `byKey` maps them to vertices. The state is the
 * vertex the route came from, -1 at the start. */
function turnRules(byKey, banned) {
  return {
    start: () => -1,
    id: (state) => state,
    step(state, step) {
      // The application's keys of the payload only, never the profile's.
      for (const k of ["n", "e", "u", "r", "k", "p", "w"]) assert.ok(!(k in step.from.payload) && !(k in step.cell));
      if (step.kind === "level") return { state };
      const [via, next] = [byKey.get(step.from.key), byKey.get(step.to)];
      if (next === state || banned.has(`${state},${via},${next}`)) return null;
      return { state: via };
    },
  };
}

test("rules keep a route off the turns they forbid, as a search over their states does", async () => {
  const { points, edges, at } = grid(12);
  // Each edge says which it is, for route.edges to give back.
  const named = edges.map((e, i) => ({ ...e, extra: [i] }));
  const file = await writeGraph({ points, edges: named, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE });
  const byKey = await keysByVertex(file, points);
  // No left or right off the trunk road at the main road, either way.
  const banned = new Set([
    `${at(5, 4)},${at(5, 5)},${at(4, 5)}`,
    `${at(5, 4)},${at(5, 5)},${at(6, 5)}`,
    `${at(5, 6)},${at(5, 5)},${at(4, 5)}`,
    `${at(5, 6)},${at(5, 5)},${at(6, 5)}`,
    `${at(2, 3)},${at(3, 3)},${at(3, 4)}`,
  ]);
  const rules = turnRules(byKey, banned);
  let differs = 0;
  for (const [a, b] of [
    [at(5, 0), at(0, 5)],
    [at(5, 11), at(11, 5)],
    [at(0, 0), at(11, 11)],
    [at(2, 3), at(3, 9)],
    [at(5, 2), at(8, 5)],
    [at(9, 1), at(1, 10)],
  ]) {
    const expected = cheapestWithTurns(points, named, a, b, banned);
    const route = await (await open(file)).route(points[a], points[b], { rules });
    assert.equal(route.found, true);
    assert.equal(route.cost, expected, `${a} → ${b}`);
    if (expected !== cheapest(points, named, a, b)) differs++;
    // The edges taken, each the network's own, adding up to the cost.
    assert.equal(route.edges.reduce((sum, e) => sum + named[e.extra[0]].cost, 0), route.cost);
    assert.deepEqual(route.edges.map((e) => e.cost), route.edges.map((e) => named[e.extra[0]].cost));
    for (const e of route.edges) {
      const edge = named[e.extra[0]];
      assert.deepEqual([byKey.get(e.from), byKey.get(e.to), e.level], [edge.from, edge.to, edge.level]);
    }
    // No turn it takes is banned, nor a turn round.
    for (let i = 1; i < route.edges.length; i++) {
      const [x, y, z] = [byKey.get(route.edges[i - 1].from), byKey.get(route.edges[i].from), byKey.get(route.edges[i].to)];
      assert.ok(!banned.has(`${x},${y},${z}`) && x !== z);
    }
  }
  // The bans change some of these routes.
  assert.ok(differs > 0);
});

test("over a hierarchy whose core is every vertex, rules see every turn, and keep to them", async () => {
  const { points, edges, at } = grid(10);
  const input = { points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
  const file = await writeGraph(input);
  const byKey = await keysByVertex(file, points);
  // Nothing contracted: every edge is one of the core's, and every turn is at a vertex the search sees.
  const ch = await writeHierarchy(input, file, { levels: 3, core: points.length });
  const banned = new Set([`${at(5, 4)},${at(5, 5)},${at(4, 5)}`, `${at(4, 5)},${at(5, 5)},${at(5, 6)}`, `${at(1, 1)},${at(2, 1)},${at(2, 2)}`]);
  const rules = turnRules(byKey, banned);
  for (const [a, b] of [
    [at(5, 0), at(0, 5)],
    [at(0, 5), at(5, 9)],
    [at(1, 1), at(2, 9)],
    [at(9, 9), at(0, 0)],
  ]) {
    const hierarchy = await RoutingHierarchy.open(new Blob([ch]), await open(file));
    const route = await hierarchy.route(points[a], points[b], { rules });
    assert.equal(route.found, true);
    assert.equal(route.cost, cheapestWithTurns(points, edges, a, b, banned), `${a} → ${b}`);
    assert.equal(costOf(route.keys.map((k) => byKey.get(k)), edges), route.cost);
    // The edges unpacked join end to end, from the start to the goal.
    const ends = route.edges.map((e) => [byKey.get(e.from), byKey.get(e.to)]);
    for (let i = 1; i < ends.length; i++) assert.equal(ends[i][0], ends[i - 1][1]);
    assert.deepEqual([ends[0][0], ends[ends.length - 1][1]], [a, b]);
  }
});

test("a rule may make a step dearer, never cheaper, and snapTo keeps an end off vertices it refuses", async () => {
  const { points, edges, at } = grid(12);
  const file = await writeGraph({ points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE });
  const byKey = await keysByVertex(file, points);
  // The trunk road at three times its cost: the route is the cheapest over those costs.
  const dearer = edges.map((e) => (e.level === 0 ? { ...e, cost: e.cost * 3 } : e));
  const weigh = {
    start: () => 0,
    id: () => 0,
    step: (state, step) => ({ state, cost: step.kind === "edge" && edges.find((e) => e.from === byKey.get(step.from.key) && e.to === byKey.get(step.to))?.level === 0 ? step.cost * 3 : step.cost }),
  };
  const [a, b] = [at(5, 0), at(5, 11)];
  const route = await (await open(file)).route(points[a], points[b], { rules: weigh });
  assert.equal(route.cost, cheapest(points, dearer, a, b));
  assert.ok(route.cost > cheapest(points, edges, a, b));
  const cheaper = { start: () => 0, id: () => 0, step: (state, step) => ({ state, cost: step.cost - 1 }) };
  await assert.rejects((await open(file)).route(points[a], points[b], { rules: cheaper }), RangeError);
  // The start's own vertex refused: the end snaps to the next nearest.
  const graph = await open(file);
  const off = await graph.route(points[a], points[b], { snapTo: (v) => byKey.get(v.key) !== a });
  assert.equal(off.found, true);
  assert.ok(off.snapped[0] > 0);
  assert.notEqual(byKey.get(off.keys[0]), a);
});

test("over a hierarchy of the upper levels and the streets near the ends, rules see both, and edges keep their numbers", async () => {
  const { points, edges, at } = grid(10);
  const named = edges.map((e, i) => ({ ...e, extra: [i] }));
  const input = { points, edges: named, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
  const file = await writeGraph(input);
  const byKey = await keysByVertex(file, points);
  // Over levels 0 and 1, nothing contracted; the streets within a radius that reaches everywhere.
  const ch = await writeHierarchy(input, file, { levels: 2, core: points.length });
  const banned = new Set([`${at(4, 5)},${at(5, 5)},${at(5, 6)}`, `${at(1, 1)},${at(2, 1)},${at(2, 2)}`, `${at(5, 3)},${at(5, 4)},${at(6, 4)}`]);
  const rules = turnRules(byKey, banned);
  for (const [a, b] of [
    [at(5, 0), at(0, 5)],
    [at(0, 5), at(5, 9)],
    [at(1, 1), at(2, 9)],
    [at(9, 9), at(0, 0)],
  ]) {
    const hierarchy = await RoutingHierarchy.open(new Blob([ch]), await open(file));
    const route = await hierarchy.route(points[a], points[b], { rules, radius: [Infinity, Infinity, 100_000] });
    assert.equal(route.found, true);
    assert.equal(route.cost, cheapestWithTurns(points, named, a, b, banned), `${a} → ${b}`);
    // Every edge, searched in the network or unpacked from the hierarchy, is the input's own.
    assert.equal(route.edges.reduce((sum, e) => sum + named[e.extra[0]].cost, 0), route.cost);
    for (const e of route.edges) assert.deepEqual([byKey.get(e.from), byKey.get(e.to)], [named[e.extra[0]].from, named[e.extra[0]].to]);
    // Their points, end to end, as the network has them, from the route's first point to its last.
    for (const e of route.edges) assert.deepEqual(e.points, [written(points[named[e.extra[0]].from]), written(points[named[e.extra[0]].to])]);
    assert.deepEqual([route.edges[0].points[0], route.edges.at(-1).points[1]], [route.line[0], route.line.at(-1)]);
  }
  // A rule that refuses every step: no route.
  const none = { start: () => 0, id: () => 0, step: () => null };
  const hierarchy = await RoutingHierarchy.open(new Blob([ch]), await open(file));
  const route = await hierarchy.route(points[at(0, 0)], points[at(9, 9)], { rules: none, radius: [Infinity, Infinity, 100_000] });
  assert.equal(route.found, false);
});

test("a hierarchy over weights finds the route cheapest by them, with rules weighing the levels below alike, and edges keep their network costs", async () => {
  const { points, edges, at } = grid(10);
  const named = edges.map((e, i) => ({ ...e, extra: [i] }));
  const input = { points, edges: named, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
  const file = await writeGraph(input);
  // The trunk road (level 0) weighed at 4 times, one of its edges left out,
  // and the streets of one row (level 2) weighed at 3 times.
  const out = named.findIndex((e) => e.level === 0 && e.from === at(5, 3) && e.to === at(5, 4));
  const weight = (e, i) => (i === out ? null : e.level === 0 ? e.cost * 4 : e.level === 2 && points[e.from][1] === points[at(0, 2)][1] && points[e.to][1] === points[e.from][1] ? e.cost * 3 : e.cost);
  const weighed = named.flatMap((e, i) => (weight(e, i) === null ? [] : [{ ...e, cost: weight(e, i) }]));
  // The weights change the cheapest route of each pair.
  for (const [a, b] of [[at(5, 0), at(5, 9)], [at(0, 2), at(9, 2)], [at(1, 1), at(8, 8)], [at(9, 9), at(0, 0)]]) {
    assert.ok(cheapest(points, weighed, a, b) > cheapest(points, named, a, b), `${a} → ${b}`);
  }
  for (const levels of [1, 2]) {
    const ch = await writeHierarchy(input, file, { levels, core: 8, weigh: weight });
    const index = await MokujiIndex.open(new Blob([ch]));
    assert.equal(index.profile.params.costs, "weighed");
    // Below the hierarchy, the network's edges as the hierarchy weighs them.
    const rules = {
      start: () => 0,
      id: () => 0,
      step: (state, step) => {
        if (step.kind !== "edge" || step.from.source !== "network") return { state };
        const w = weight(named[step.numbers[3]], step.numbers[3]);
        return w === null ? null : { state, cost: w };
      },
    };
    const radius = levels === 1 ? [Infinity, 100_000, 100_000] : [Infinity, Infinity, 100_000];
    for (const [a, b] of [
      [at(5, 0), at(5, 9)],
      [at(0, 2), at(9, 2)],
      [at(1, 1), at(8, 8)],
      [at(9, 9), at(0, 0)],
    ]) {
      const hierarchy = await RoutingHierarchy.open(new Blob([ch]), await open(file));
      const route = await hierarchy.route(points[a], points[b], { rules, radius });
      assert.equal(route.found, true);
      assert.equal(route.cost, cheapest(points, weighed, a, b), `${levels}: ${a} → ${b}`);
      // Each edge's cost is the network's, and their weights add up to the route's.
      for (const e of route.edges) assert.equal(e.cost, named[e.extra[0]].cost);
      assert.equal(route.edges.reduce((sum, e) => sum + weight(named[e.extra[0]], e.extra[0]), 0), route.cost);
      assert.ok(route.edges.every((e) => e.extra[0] !== out));
    }
    // Without rules, the levels below would be searched by their own costs.
    const hierarchy = await RoutingHierarchy.open(new Blob([ch]), await open(file));
    await assert.rejects(hierarchy.route(points[at(0, 0)], points[at(9, 9)], { radius }), /weighed costs/);
  }
  // Over every level, no level is below: no rules are needed.
  const all = await writeHierarchy(input, file, { levels: 3, core: 8, weigh: weight });
  const route = await (await RoutingHierarchy.open(new Blob([all]), await open(file))).route(points[at(1, 1)], points[at(8, 8)]);
  assert.equal(route.cost, cheapest(points, weighed, at(1, 1), at(8, 8)));
  // A weight below the cost, or not an integer, is refused.
  await assert.rejects(writeHierarchy(input, file, { weigh: (e) => e.cost - 1 }), /no less than its cost/);
  await assert.rejects(writeHierarchy(input, file, { weigh: (e) => e.cost + 0.5 }), /no less than its cost/);
});

test("a rule reads a step's and a vertex's numbers one by one as in their arrays, over the network and through a hierarchy", async () => {
  const { points, edges, at } = grid(10);
  const named = edges.map((e, i) => ({ ...e, extra: [i, i * 2] }));
  const input = { points, edges: named, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE, vertexExtra: points.map((_, i) => [i]) };
  const file = await writeGraph(input);
  const ch = await writeHierarchy(input, file, { levels: 1, core: 8 });
  const seen = { steps: 0, kinds: new Set(), sources: new Set() };
  const rules = {
    start: () => 0,
    id: () => 0,
    step: (state, step) => {
      seen.steps++;
      seen.kinds.add(step.kind);
      seen.sources.add(step.from.source);
      const n = step.numbers;
      for (let j = 0; j < n.length; j++) assert.equal(step.number(j), n[j]);
      assert.equal(step.number(n.length), undefined);
      assert.equal(step.number(-1), undefined);
      assert.equal(step.number("1"), undefined);
      const v = step.from.numbers;
      for (let j = 0; j < v.length; j++) assert.equal(step.from.number(j), v[j]);
      assert.equal(step.from.number(v.length), undefined);
      // Made when read, once: the same arrays read again.
      assert.equal(step.from.keys, step.from.keys);
      assert.equal(step.from.keys[0], step.from.key);
      assert.deepEqual(step.from.point, [step.from.number(0) / 1e6, step.from.number(1) / 1e6]);
      return { state };
    },
  };
  const graph = await open(file);
  await graph.route(points[at(1, 1)], points[at(8, 8)], { rules });
  const hierarchy = await RoutingHierarchy.open(new Blob([ch]), await open(file));
  await hierarchy.route(points[at(1, 1)], points[at(8, 8)], { rules, radius: [Infinity, 100_000, 100_000] });
  assert.ok(seen.steps > 0);
  assert.deepEqual([...seen.sources].sort(), ["hierarchy", "network"]);
  for (const kind of ["edge", "level", "up", "down"]) assert.ok(seen.kinds.has(kind), kind);
});

test("snapTo keeps an end off a vertex over a hierarchy that snaps in its own cells", async () => {
  const { points, edges, at } = grid(10);
  const input = { points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
  const file = await writeGraph(input);
  const byKey = await keysByVertex(file, points);
  const ch = await writeHierarchy(input, file, { levels: 3, core: 4 });
  const graph = await open(file);
  const hierarchy = await RoutingHierarchy.open(new Blob([ch]), graph);
  const seen = new Set();
  const route = await hierarchy.route(points[at(3, 3)], points[at(8, 8)], {
    snapTo: (v) => {
      seen.add(v.source);
      return byKey.get(v.key) !== at(3, 3);
    },
  });
  assert.equal(route.found, true);
  assert.ok(route.snapped[0] > 0);
  assert.notEqual(byKey.get(route.keys[0]), at(3, 3));
  // Snapped in the hierarchy's cells, without the network's.
  assert.deepEqual([...seen], ["hierarchy"]);
  assert.equal(graph.cells.size, 0);
});

test("the search's typed-array maps, states, queue and lists hold what a Map, objects and arrays would", async () => {
  const { KeyMap, Lists, StateHeap, States } = await import("../dist/routing/states.js");
  // Keys past 2^32, as a key of a file with many cells is, and enough to grow.
  const map = new KeyMap(4);
  const keys = Array.from({ length: 5000 }, (_, i) => (i % 7) * 2 ** 40 + i * 2 ** 20 + (i % 13));
  keys.forEach((k, i) => map.set(k, i));
  keys.forEach((k, i) => assert.equal(map.get(k), i));
  assert.equal(map.get(3 * 2 ** 41 + 1), -1);
  map.set(keys[0], 99);
  assert.equal(map.get(keys[0]), 99);
  // A key in two application states is two states; the same twice is one.
  const states = new States(true);
  const a = states.make(7, { came: 1 }, 1);
  const b = states.make(7, { came: 2 }, 2);
  assert.notEqual(a, b);
  assert.equal(states.make(7, { came: 1 }, 1), a);
  assert.equal(states.find(7, 2), b);
  assert.equal(states.find(7, 3), -1);
  assert.deepEqual(states.state(b), { came: 2 });
  for (let i = 0; i < 3000; i++) states.make(100 + i, null, 0);
  assert.equal(states.size, 3002);
  assert.equal(states.key[a], 7);
  // Least first, however pushed.
  const heap = new StateHeap();
  const fs = Array.from({ length: 3000 }, (_, i) => (i * 7919) % 3001);
  fs.forEach((f, i) => heap.push(f, f * 2, i));
  const popped = [];
  while (heap.size) {
    const s = heap.pop();
    // The cost is the one pushed with the state.
    assert.equal(heap.popped, fs[s] * 2);
    popped.push(heap.popped / 2);
  }
  assert.deepEqual(popped, [...fs].sort((x, y) => x - y));
  // Lists in the order their pairs come, empty where a place has none.
  const pairs = [[2, 10], [0, 11], [2, 12], [3, 13]];
  const lists = Lists.of(5, pairs.length, (i) => pairs[i][0], (i) => pairs[i][1]);
  assert.deepEqual([0, 1, 2, 3, 4].map((p) => [...lists.get(p)]), [[11], [], [10, 12], [13], []]);
  // Past the places, or none, a place has nothing.
  assert.deepEqual([5, -1, undefined, NaN].map((p) => lists.get(p).length), [0, 0, 0, 0]);
  // Ids are one as their strings are: 1 and "1", NaN and NaN.
  const byString = new States(true);
  assert.equal(byString.make(3, "a", 1), byString.make(3, "b", "1"));
  assert.equal(byString.make(3, "c", NaN), byString.make(3, "d", NaN));
  assert.equal(byString.size, 2);
  // A value of 0, and key 0.
  const zero = new KeyMap();
  zero.set(0, 0);
  assert.deepEqual([zero.get(0), zero.get(1)], [0, -1]);
});

test("prefetch may name the levels whose cells it reads around, and finds the same route", async () => {
  const { points, edges, at } = grid(12);
  const file = await writeGraph({ points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE });
  const runs = [];
  for (const prefetch of [true, [0], false]) {
    const graph = await open(file);
    const route = await graph.route(points[at(0, 0)], points[at(11, 11)], { prefetch });
    runs.push([route.cost, graph.cells.size]);
  }
  assert.equal(new Set(runs.map((r) => r[0])).size, 1);
  // Around level 0's cells only, no more than around every level's, and no fewer than around none.
  assert.ok(runs[1][1] <= runs[0][1] && runs[1][1] >= runs[2][1]);
});

test("hierarchies over one file may share its core, read once, and route as one that reads it", async () => {
  const { points, edges, at } = grid(10);
  const input = { points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
  const file = await writeGraph(input);
  const ch = await writeHierarchy(input, file, { levels: 3, core: 8 });
  const index = await MokujiIndex.open(new Blob([ch]), { residentDictionary: true });
  const core = await RoutingHierarchy.readCore(index);
  const own = await (await RoutingHierarchy.open(new Blob([ch]), await open(file))).route(points[at(1, 1)], points[at(8, 8)]);
  for (let i = 0; i < 2; i++) {
    const shared = new RoutingHierarchy(index, await open(file), core);
    const route = await shared.route(points[at(1, 1)], points[at(8, 8)]);
    assert.equal(route.cost, own.cost);
    // The core is not read again: a round fewer, or as many where the cells around the ends came with it.
    assert.ok(shared.rounds <= own.rounds);
  }
  const other = await MokujiIndex.open(new Blob([ch]), { residentDictionary: true });
  const graph = await open(file);
  new RoutingHierarchy(other, graph);
  assert.throws(() => new RoutingHierarchy(other, graph, core), /another file/);
  // The cells near a point, for an application reading ahead: a distance it can cover.
  const h = new RoutingHierarchy(index, graph);
  assert.ok((await h.cellsNear(points[at(1, 1)], 0)).length > 0);
  await assert.rejects(h.cellsNear(points[at(1, 1)], Infinity), /0 metres or more/);
  // A vertex's keys, where its cell is read.
  const key = (await graph.route(points[at(1, 1)], points[at(2, 2)])).keys[0];
  assert.equal(graph.keysOf(key)[0], key);
  assert.equal((await open(file)).keysOf(key), null);
});

/** A dense grid and, to its east, a sparse one joined to it: one level, by
 * the metre, so that the sparse grid's cells are coarse. */
function denseAndSparse() {
  const points = [];
  const edges = [];
  const road = (a, b) => {
    const dm = Math.ceil(metres(points[a], points[b]) * 10);
    edges.push({ from: a, to: b, cost: dm, level: 0, extra: [a % 7] }, { from: b, to: a, cost: dm, level: 0, extra: [b % 7] });
  };
  const at = (base, size, x, y) => base + y * size + x;
  for (let y = 0; y < 12; y++) for (let x = 0; x < 12; x++) points.push([139.7 + x * 0.003, 35.65 + y * 0.003]);
  const sparse = points.length;
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) points.push([139.76 + x * 0.011, 35.65 + y * 0.011]);
  for (let y = 0; y < 12; y++) for (let x = 0; x < 12; x++) {
    if (x + 1 < 12) road(at(0, 12, x, y), at(0, 12, x + 1, y));
    if (y + 1 < 12) road(at(0, 12, x, y), at(0, 12, x, y + 1));
  }
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    if (x + 1 < 8) road(at(sparse, 8, x, y), at(sparse, 8, x + 1, y));
    if (y + 1 < 8) road(at(sparse, 8, x, y), at(sparse, 8, x, y + 1));
  }
  road(at(0, 12, 11, 3), at(sparse, 8, 0, 0));
  return { points, edges, dense: (x, y) => at(0, 12, x, y), sparse: (x, y) => at(sparse, 8, x, y) };
}

test("coarse cells hold a sparse place's vertices, and a route over them costs the cheapest path's", async () => {
  const { points, edges, dense, sparse } = denseAndSparse();
  const input = { points, edges, precisions: [6], cost: "dm", metadata: SOURCE, coarse: { precisions: [5], most: 40 } };
  const file = await writeGraph(input);
  const graph = await open(file);
  assert.deepEqual(graph.params.coarsePrecisions, [5]);
  assert.equal(graph.params.costPerKm >= 9999, true);
  const plain = await open(await writeGraph({ ...input, coarse: undefined }));
  assert.ok(graph.index.numDocs < plain.index.numDocs, `${graph.index.numDocs} documents, ${plain.index.numDocs} without coarse cells`);
  for (const [a, b] of [
    [dense(0, 0), sparse(7, 7)],
    [sparse(1, 6), sparse(6, 1)],
    [sparse(7, 0), dense(2, 10)],
  ]) {
    const route = await graph.route(points[a], points[b]);
    assert.equal(route.found, true);
    assert.equal(route.cost, cheapest(points, edges, a, b));
    assert.equal(route.cost, (await plain.route(points[a], points[b])).cost);
    // Each edge's numbers where `index` says, in its cell.
    for (const e of route.edges) {
      const cell = graph.cells.get(Math.floor(e.from / graph.unit));
      assert.equal(cell.e[e.index + 1], e.to);
      assert.equal(cell.e[e.index + 2], e.cost);
    }
  }
  // An end snaps no further than it would without coarse cells: a point
  // between the sparse grid's vertices, nearer none in its own cells, is
  // not snapped to a vertex further off in the coarse cell.
  const p = [139.76 + 0.0055, 35.65 + 0.0055];
  const q = points[sparse(5, 5)];
  const [withCoarse, without] = [await graph.route(p, q), await plain.route(p, q)];
  assert.equal(withCoarse.found, without.found);
  if (without.found) assert.deepEqual(withCoarse.snapped, without.snapped);
  else assert.equal(withCoarse.reason, without.reason);
  // A hierarchy is not written, nor searched, over coarse cells.
  await assert.rejects(writeHierarchy(input, file, { levels: 1, core: 8 }), RoutingError);
});

test("a search kept within the cells along a line, and cells read once by searches at once", async () => {
  const { points, edges, dense, sparse } = denseAndSparse();
  const file = await writeGraph({ points, edges, precisions: [6], cost: "dm", metadata: SOURCE, coarse: { precisions: [5], most: 40 } });
  const a = dense(0, 3), b = sparse(7, 0);
  const free = await (await open(file)).route(points[a], points[b]);
  const graph = await open(file);
  const corridor = await graph.cellsAlong(free.line, 500);
  const along = await graph.route(points[a], points[b], { within: corridor });
  assert.equal(along.found, true);
  assert.equal(along.cost, free.cost);
  for (const k of along.keys) assert.ok(corridor.includes(Math.floor(k / graph.unit)));
  // A corridor that leaves out the cells between the ends finds no route.
  const ends = [...new Set([...(await graph.cellsAround(points[a], 0)), ...(await graph.cellsAround(points[b], 0))])];
  const cut = await graph.route(points[a], points[b], { within: ends });
  assert.equal(cut.found, false);
  await assert.rejects(graph.route(points[a], points[b], { within: [graph.index.numDocs] }), RangeError);
  await assert.rejects(graph.cellsAlong(free.line, -1), RangeError);
  // Near a pole, and across the antimeridian, a corridor is still a corridor:
  // once round at most, and the shorter way.
  assert.deepEqual(await graph.cellsAlong([[0, 89.9999], [10, 90]], 100), []);
  assert.deepEqual(await graph.cellsAlong([[179.99, 35.65], [-179.99, 35.65]], 100), []);
  await assert.rejects(graph.cellsAlong(free.line, 100, [1]), RangeError);
  // A one-shot array or set alike.
  assert.equal((await graph.route(points[a], points[b], { within: new Set(corridor) })).cost, free.cost);
  // Two searches at once read each cell once.
  const fresh = await open(file);
  const [x, y] = await Promise.all([fresh.route(points[a], points[b]), fresh.route(points[a], points[b])]);
  assert.equal(x.cost, y.cost);
  const once = await open(file);
  await once.route(points[a], points[b]);
  assert.equal(fresh.index.stats.bytes, once.index.stats.bytes);
});
