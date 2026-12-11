import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_ATTEMPTS, RoutingGraph, RoutingLines, directionOf, instructions, routeThrough, stepsOf, turnAngle, writeGraph, writeLines } from "../dist/routing/index.js";

const SOURCE = { sources: [{ contentHash: "sha2-256:" + "0".repeat(64) }] };
const open = async (bytes) => RoutingGraph.open(new Blob([bytes]));

// A line east, then north: a left turn at the corner (bearings clockwise).
const east = 0.001, north = 0.001;
const corner = [[139, 35], [139 + east, 35], [139 + 2 * east, 35], [139 + 2 * east, 35 + north], [139 + 2 * east, 35 + 2 * north]];

test("a turn's way is the change of bearing either side", () => {
  assert.ok(Math.abs(turnAngle(corner, 2) + 90) < 0.5);
  assert.ok(Math.abs(turnAngle(corner, 1)) < 0.5);
  assert.equal(turnAngle(corner, 0), null);
  assert.deepEqual([0, 30, -90, 150, 179].map((a) => directionOf(a)), ["straight", "slight right", "left", "sharp right", "uturn"]);
  // A turn of 40° is a turn where turns start at 30°.
  assert.equal(directionOf(40, 30), "right");
});

test("an instruction where the road changes or the line turns, with the metres to the next", () => {
  const steps = [
    { line: [0, 1], metres: 90, name: "一番通り" },
    { line: [1, 2], metres: 90, name: "二番通り" },
    { line: [2, 3], metres: 110, name: null },
    { line: [3, 4], metres: 110, name: null },
  ];
  const out = instructions(corner, [steps], { junctions: [{ name: "角", at: 2 }] });
  assert.deepEqual(
    out.map((i) => [i.type, i.direction ?? null, i.name, i.junction, i.metres]),
    [
      ["depart", null, "一番通り", null, 90],
      ["continue", "straight", "二番通り", null, 90],
      ["turn", "left", null, "角", 220],
      ["arrive", null, null, null, 0],
    ],
  );
  // The same name with other routes is another road; two legs meet at a waypoint.
  const numbered = [
    { line: [0, 1], metres: 90, name: "国道", routes: [{ ref: "1" }] },
    { line: [1, 2], metres: 90, name: "国道", routes: [{ ref: "15" }] },
  ];
  const legs = instructions(corner, [numbered, [{ line: [2, 4], metres: 220, name: null }]]);
  assert.deepEqual(legs.map((i) => i.type), ["depart", "continue", "waypoint", "arrive"]);
  assert.deepEqual(legs[1].routes, [{ ref: "15" }]);
});

/** A street of `n` points 0.003° apart, east, both ways, at level 2 of three. */
async function street(n) {
  const points = Array.from({ length: n }, (_, i) => [139.7 + i * 0.003, 35.65]);
  const edges = [];
  for (let i = 0; i + 1 < n; i++) edges.push({ from: i, to: i + 1, cost: 300, level: 2 }, { from: i + 1, to: i, cost: 300, level: 2 });
  const input = { points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
  return { points, edges, input, file: await writeGraph(input) };
}

test("steps from a line file's edges, and their instructions", async () => {
  const { points, edges, input, file } = await street(4);
  // Each edge bends north halfway, and is named by its first point.
  const lines = edges.map((e) => ({ points: [[(points[e.from][0] + points[e.to][0]) / 2, 35.6505]], attributes: [`通り${Math.min(e.from, e.to) < 1 ? "A" : "B"}`] }));
  const graph = await open(file);
  const lineFile = await RoutingLines.open(new Blob([await writeLines(input, file, lines)]), graph);
  const route = await graph.route(points[0], points[3]);
  const { line, edges: told } = await lineFile.follow(route.edges);
  const steps = stepsOf(line, told);
  assert.deepEqual(steps.map((s) => [s.line, s.name]), [[[0, 2], "通りA"], [[2, 4], "通りB"], [[4, 6], "通りB"]]);
  // Along the bends: each 271 m street, bent 55 m north halfway, is
  // 2 × √(135.5² + 55.6²) ≈ 293 m.
  const total = steps.reduce((t, s) => t + s.metres, 0);
  assert.ok(Math.abs(total - 3 * 293) < 5, `${total}`);
  // Into 通りB where the bends either side meet, some 44° apart: "keep".
  const told2 = instructions(line, [steps]);
  assert.deepEqual(told2.map((i) => [i.type, i.name]), [["depart", "通りA"], ["keep", "通りB"], ["arrive", null]]);
  assert.ok(Math.abs(Math.abs(told2[1].angle) - 44) <= 2, `${told2[1].angle}`);
});

test("a leg not connected is searched again with what LegOptions gives next", async () => {
  const { points, file } = await street(12);
  // The streets only within 400 m of an end: the middle of a 3 km street is
  // left out, so the ends do not join; then everywhere.
  const radii = [[Infinity, Infinity, 400], [Infinity, Infinity, Infinity]];
  const asked = [];
  const legOptions = ({ index, attempt }) => {
    asked.push([index, attempt]);
    return attempt < radii.length ? { radius: radii[attempt] } : null;
  };
  const r = await routeThrough(await open(file), [points[0], points[11]], legOptions);
  assert.equal(r.found, true);
  assert.deepEqual(r.attempts, [2]);
  assert.equal(r.cost, 11 * 300);
  assert.deepEqual(asked, [[0, 0], [0, 1]]);
  // With nothing more to try, the last attempt's answer.
  const once = await routeThrough(await open(file), [points[0], points[11]], ({ attempt }) => (attempt === 0 ? { radius: radii[0] } : null));
  assert.equal(once.found, false);
  assert.equal(once.reason, "not connected");
  assert.deepEqual(once.attempts, [1]);
  // Each leg its own: a short leg needs one, a long one two.
  const two = await routeThrough(await open(file), [points[0], points[1], points[11]], legOptions);
  assert.equal(two.found, true);
  assert.deepEqual(two.attempts, [1, 2]);
  // Fixed options are one search a leg.
  const fixed = await routeThrough(await open(file), [points[0], points[11]], { radius: radii[0] });
  assert.equal(fixed.found, false);
  assert.deepEqual(fixed.attempts, [1]);
});

test("LegOptions that ignore the attempt end, and give one search at least", async () => {
  const { points, file } = await street(12);
  const narrow = await routeThrough(await open(file), [points[0], points[11]], () => ({ radius: [Infinity, Infinity, 400] }));
  assert.equal(narrow.found, false);
  assert.deepEqual(narrow.attempts, [MAX_ATTEMPTS]);
  await assert.rejects(routeThrough(await open(file), [points[0], points[11]], () => null), RangeError);
});

test("a leg of no step gives no instruction, and the first with steps departs", () => {
  const out = instructions(corner, [[], [{ line: [0, 2], metres: 180, name: "一番通り" }], [{ line: [2, 4], metres: 220, name: null }]]);
  assert.deepEqual(out.map((i) => i.type), ["depart", "waypoint", "arrive"]);
});

test("one leg's steps end where the next leg starts", async () => {
  const { points, edges, input, file } = await street(4);
  const lines = edges.map((e) => ({ points: [[(points[e.from][0] + points[e.to][0]) / 2, 35.6505]], attributes: ["通り"] }));
  const graph = await open(file);
  const lineFile = await RoutingLines.open(new Blob([await writeLines(input, file, lines)]), graph);
  const through = await routeThrough(graph, [points[0], points[2], points[3]]);
  const { line, edges: told } = await lineFile.follow(through.edges);
  const split = through.starts[1].edge;
  const end = told[split].at;
  const legs = [stepsOf(line, told.slice(0, split), undefined, end), stepsOf(line, told.slice(split))];
  assert.deepEqual(legs.map((l) => l.map((s) => s.line)), [[[0, 2], [2, 4]], [[4, 6]]]);
  assert.deepEqual(instructions(line, legs).map((i) => [i.type, i.at]), [["depart", 0], ["waypoint", 4], ["arrive", 6]]);
});
