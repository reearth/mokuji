import assert from "node:assert/strict";
import { test } from "node:test";
import { RoutingGraph, RoutingHierarchy, RoutingLines, metres, routeThrough, writeGraph, writeHierarchy, writeLines } from "../dist/routing/index.js";

const SOURCE = { sources: [{ contentHash: "sha2-256:" + "0".repeat(64) }] };

/** A grid of streets, `size` by `size` points 0.003° apart near Tokyo, both
 * ways, with column 3 a trunk road at level 0 and row 3 a main road at
 * level 1, the rest streets at level 2. Each directed edge is a link of its
 * own, numbered from 1 in the order of `edges`; with `shared`, a row or a
 * column one way is one link, so a route stays on a link past its vertices.
 * With `loops`, the trunk road has a loop (a turning circle) at rows 1 and 5. */
function grid(size = 7, { shared = false, loops = false } = {}) {
  const points = [];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) points.push([139.7 + x * 0.003, 35.65 + y * 0.003]);
  const at = (x, y) => y * size + x;
  const edges = [];
  const road = (a, b, kmh, level, links) => {
    const ds = Math.ceil((metres(points[a], points[b]) / (kmh / 3.6)) * 10);
    const [ab, ba] = shared ? links : [edges.length + 1, edges.length + 2];
    edges.push({ from: a, to: b, cost: ds, level, link: ab }, { from: b, to: a, cost: ds, level, link: ba });
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (x + 1 < size) road(at(x, y), at(x + 1, y), y === 3 ? 60 : 30, y === 3 ? 1 : 2, [1000 + y * 2, 1001 + y * 2]);
      if (y + 1 < size) road(at(x, y), at(x, y + 1), x === 3 ? 90 : 30, x === 3 ? 0 : 2, [2000 + x * 2, 2001 + x * 2]);
    }
  }
  if (loops) for (const y of [1, 5]) edges.push({ from: at(3, y), to: at(3, y), cost: 300, level: 0, link: 3000 + y });
  return { points, edges, at };
}

/** A seeded random number generator, for repeatable random rules. */
function random(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/**
 * The cheapest cost from `a` to `b` keeping to the rules, by Dijkstra over
 * states in memory, written from PROFILES.md alone: the link arrived by, the
 * vertex arrived from, and the sequences a route is along.
 */
function cheapest({ points, edges, transitions = [], sequences = [], mayTurnBack = null }, a, b) {
  const out = points.map(() => []);
  for (const e of edges) out[e.from].push(e);
  const t = new Map(transitions.map((x) => [`${x.at}:${x.from}:${x.to}`, x.cost]));
  const steps = new Map(); // vertex → [sequence, step, from, to, then]
  for (const q of sequences) {
    q.steps.forEach((s, k) => {
      const list = steps.get(s.at) ?? steps.set(s.at, []).get(s.at);
      list.push([q.id, k, s.from, s.to, k === q.steps.length - 1 ? q.cost : -2]);
    });
  }
  const move = (v, link, along, out) => {
    let added = t.get(`${v}:${link}:${out}`) ?? 0;
    if (added === -1) return null;
    const here = steps.get(v) ?? [];
    const next = [];
    for (const [q, k] of along) {
      const s = here.find((x) => x[0] === q && x[1] === k && x[2] === link && x[3] === out);
      if (s) {
        if (s[4] === -1) return null;
        if (s[4] === -2) next.push([q, k + 1]);
        else added += s[4];
      } else if (out === link && link !== 0 && !here.some((x) => x[0] === q && x[1] === k)) next.push([q, k]);
    }
    for (const s of here) {
      if (s[1] !== 0 || s[2] !== link || s[3] !== out) continue;
      if (s[4] === -1) return null;
      if (s[4] === -2) next.push([s[0], 1]);
      else added += s[4];
    }
    // Along a step of a sequence once, however reached (PROFILES.md).
    const once = [...new Map(next.map((x) => [x.join(), x])).values()];
    once.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    return { added, along: once };
  };
  const id = (s) => `${s.v}|${s.link}|${s.prev}|${JSON.stringify(s.along)}`;
  const start = { v: a, link: 0, prev: -1, along: [] };
  const best = new Map([[id(start), 0]]);
  const states = new Map([[id(start), start]]);
  const done = new Set();
  for (;;) {
    let k = null;
    for (const [x, g] of best) if (!done.has(x) && (k === null || g < best.get(k))) k = x;
    if (k === null) return null;
    const s = states.get(k);
    const g = best.get(k);
    if (s.v === b) return g;
    done.add(k);
    for (const e of out[s.v]) {
      if (mayTurnBack && e.to === s.prev && !mayTurnBack(s.v)) continue;
      const m = move(s.v, s.link, s.along, e.link ?? 0);
      if (!m) continue;
      const n = { v: e.to, link: e.link ?? 0, prev: s.v, along: m.along };
      const ng = g + e.cost + m.added;
      if (ng < (best.get(id(n)) ?? Infinity)) {
        best.set(id(n), ng);
        states.set(id(n), n);
      }
    }
  }
}

/** The link of the edge from `a` to `b`. */
const linkOf = (edges, a, b) => edges.find((e) => e.from === a && e.to === b).link;

async function open(bytes) {
  return RoutingGraph.open(new Blob([bytes]));
}

test("a transition barred is not made, and one that costs adds its cost", async () => {
  const { points, edges, at } = grid();
  const x = at(3, 3);
  // Left and right off the trunk road northbound at the crossing: barred,
  // and straight on costs a minute.
  const transitions = [
    { at: x, from: linkOf(edges, at(3, 2), x), to: linkOf(edges, x, at(2, 3)), cost: -1 },
    { at: x, from: linkOf(edges, at(3, 2), x), to: linkOf(edges, x, at(4, 3)), cost: -1 },
    { at: x, from: linkOf(edges, at(3, 2), x), to: linkOf(edges, x, at(3, 4)), cost: 600 },
  ];
  const input = { points, edges, transitions, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
  const file = await writeGraph(input);
  for (const [a, b] of [
    [at(3, 0), at(0, 3)],
    [at(3, 0), at(6, 3)],
    [at(3, 0), at(3, 6)],
    [at(0, 3), at(3, 6)],
  ]) {
    const graph = await open(file);
    const route = await graph.route(points[a], points[b]);
    assert.equal(route.found, true);
    assert.equal(route.cost, cheapest(input, a, b), `${a} → ${b}`);
    // Without them, the plain cheapest path.
    const plain = await (await open(file)).route(points[a], points[b], { transitions: false });
    assert.equal(plain.cost, cheapest({ points, edges }, a, b));
  }
  // The left turn the rule bars is not on the route.
  const graph = await open(file);
  const r = await graph.route(points[at(3, 0)], points[at(0, 3)]);
  const turned = r.edges.some((e, i) => i > 0 && r.edges[i - 1].to === r.edges[i].from && r.edges[i - 1].extra[0] === transitions[0].from && e.extra[0] === transitions[0].to);
  assert.equal(turned, false);
});

test("a sequence counts only made in turn, and a route stays along it on its link", async () => {
  const { points, edges, at } = grid();
  // Turning off column 0 east onto row 1, then at once north onto column 1:
  // barred. Each alone is free.
  const sequences = [
    {
      id: 7,
      steps: [
        { at: at(0, 1), from: linkOf(edges, at(0, 0), at(0, 1)), to: linkOf(edges, at(0, 1), at(1, 1)) },
        { at: at(1, 1), from: linkOf(edges, at(0, 1), at(1, 1)), to: linkOf(edges, at(1, 1), at(1, 2)) },
      ],
      cost: -1,
    },
    // And a long one over three vertices that costs ten seconds.
    {
      id: 8,
      steps: [
        { at: at(2, 0), from: linkOf(edges, at(1, 0), at(2, 0)), to: linkOf(edges, at(2, 0), at(2, 1)) },
        { at: at(2, 1), from: linkOf(edges, at(2, 0), at(2, 1)), to: linkOf(edges, at(2, 1), at(2, 2)) },
        { at: at(2, 2), from: linkOf(edges, at(2, 1), at(2, 2)), to: linkOf(edges, at(2, 2), at(3, 2)) },
      ],
      cost: 100,
    },
  ];
  const input = { points, edges, sequences, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
  const file = await writeGraph(input);
  for (const [a, b] of [
    [at(0, 0), at(1, 2)],
    [at(0, 0), at(1, 1)],
    [at(1, 0), at(3, 2)],
    [at(0, 0), at(4, 4)],
  ]) {
    const route = await (await open(file)).route(points[a], points[b]);
    assert.equal(route.cost, cheapest(input, a, b), `${a} → ${b}`);
  }
});

test("a route turns back only where the file says it may, or round a loop", async () => {
  // A road from 0 through 1 and 2 to 3, with a branch from 1 to 4: turning
  // off it at 1 towards 4, coming from 0, is barred, so a route from 0 to 4
  // goes on to 2 or 3 and comes back. Only 3, the road's end, lets a route
  // turn back; with `loop`, 2 has a turning circle.
  const points = [0, 1, 2, 3].map((x) => [139.7 + x * 0.003, 35.65]).concat([[139.703, 35.653]]);
  const both = (a, b, link) => [
    { from: a, to: b, cost: 100, level: 0, link },
    { from: b, to: a, cost: 100, level: 0, link: link + 1 },
  ];
  for (const loop of [false, true]) {
    const edges = [...both(0, 1, 10), ...both(1, 2, 20), ...both(2, 3, 30), ...both(1, 4, 40), ...(loop ? [{ from: 2, to: 2, cost: 30, level: 0, link: 50 }] : [])];
    const mayTurnBack = (v) => v === 3;
    const input = {
      points,
      edges,
      vertexExtra: points.map((_, v) => [mayTurnBack(v) ? 1 : 0]),
      turnBack: { place: 2, mask: 1 },
      transitions: [{ at: 1, from: 10, to: 40, cost: -1 }],
      precisions: [4],
      cost: "ds",
      metadata: SOURCE,
    };
    const file = await writeGraph(input);
    const want = cheapest({ ...input, mayTurnBack }, 0, 4);
    // Round the loop at 2 (30), or on to 3 and back: 0→1→2→(…)→2→1→4.
    assert.equal(want, loop ? 100 * 4 + 30 : 100 * 6);
    const over = await (await open(file)).route(points[0], points[4]);
    assert.equal(over.cost, want);
    // Through a hierarchy that contracts all it may.
    const graph = await open(file);
    const h = await RoutingHierarchy.open(new Blob([await writeHierarchy(input, file, { levels: 1, core: 0 })]), graph);
    const through = await h.route(points[0], points[4]);
    assert.equal(through.cost, want, `through a hierarchy, ${loop ? "with" : "without"} a loop`);
    // Turning back anywhere, over the network only.
    const anywhere = await (await open(file)).route(points[0], points[4], { transitions: { turnBack: false } });
    assert.equal(anywhere.cost, 100 * 4);
    await assert.rejects(h.route(points[0], points[4], { transitions: { turnBack: false } }), RangeError);
    await assert.rejects(h.route(points[0], points[4], { transitions: false }), RangeError);
  }
});

test("a sequence along a link that is a loop is one state however often it is gone round", async () => {
  // A ring line 0→1→2→0 of one link, whose step 0 at 0 is from the ring onto
  // the ring; a goal off the ring that cannot be reached: the search ends.
  const points = [0, 1, 2].map((x) => [139.7 + x * 0.003, 35.65 + (x === 1 ? 0.003 : 0)]).concat([[139.8, 35.8]]);
  const edges = [
    { from: 0, to: 1, cost: 100, level: 0, link: 7 },
    { from: 1, to: 2, cost: 100, level: 0, link: 7 },
    { from: 2, to: 0, cost: 100, level: 0, link: 7 },
    { from: 3, to: 3, cost: 100, level: 0, link: 9 },
  ];
  // Its step 1 is off the ring, so a route on the ring stays along it, and
  // makes step 0 again at each lap.
  const sequences = [{ id: 1, steps: [{ at: 0, from: 7, to: 7 }, { at: 3, from: 7, to: 9 }], cost: -1 }];
  const file = await writeGraph({ points, edges, sequences, precisions: [3], cost: "ds", metadata: SOURCE });
  const r = await (await open(file)).route(points[1], points[3]);
  assert.equal(r.found, false);
  assert.ok(r.expanded < 20, `expanded ${r.expanded}`);
});

test("rules weigh transitions, and the application's rules follow the file's", async () => {
  const { points, edges, at } = grid();
  const x = at(3, 3);
  const transitions = [{ at: x, from: linkOf(edges, at(3, 2), x), to: linkOf(edges, x, at(3, 4)), cost: 600 }];
  const input = { points, edges, transitions, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
  const file = await writeGraph(input);
  const [a, b] = [at(3, 0), at(3, 6)];
  // Weighed at nothing, the plain path; barred, around it.
  const free = await (await open(file)).route(points[a], points[b], { transitions: { cost: () => 0 } });
  assert.equal(free.cost, cheapest({ points, edges }, a, b));
  const barred = await (await open(file)).route(points[a], points[b], { transitions: { cost: () => null } });
  assert.equal(barred.cost, cheapest({ ...input, transitions: [{ ...transitions[0], cost: -1 }] }, a, b));
  // The application's rules see the step's cost with the transition's.
  const seen = [];
  const rules = { start: () => 0, id: () => 0, step: (s, step) => (seen.push(step.cost), { state: s }) };
  const both = await (await open(file)).route(points[a], points[b], { rules });
  assert.equal(both.cost, cheapest(input, a, b));
  assert.ok(seen.some((c) => c >= 600));
});

test("a route through a hierarchy keeps to the rules as one over the network does", async () => {
  for (const [seed, shape] of [
    [1, {}],
    [2, {}],
    [3, { shared: true }],
    [4, { shared: true, loops: true }],
    [5, { loops: true }],
    [6, { shared: true, loops: true }],
  ]) {
    const { points, edges, at } = grid(7, shape);
    const rnd = random(seed);
    const out = points.map(() => []);
    const into = points.map(() => []);
    for (const e of edges) {
      out[e.from].push(e);
      into[e.to].push(e);
    }
    // Random transitions at random vertices: barred or costing, and a
    // sequence or two.
    const transitions = [];
    for (let v = 0; v < points.length; v++) {
      if (rnd() > 0.3) continue;
      for (const i of into[v]) for (const o of out[v]) if (rnd() < 0.3) transitions.push({ at: v, from: i.link, to: o.link, cost: rnd() < 0.6 ? -1 : Math.floor(rnd() * 300) });
    }
    const sequences = [];
    for (let s = 0; s < 3; s++) {
      const v = Math.floor(rnd() * points.length);
      const i = into[v][Math.floor(rnd() * into[v].length)];
      const o = out[v][Math.floor(rnd() * out[v].length)];
      // With shared links, the next step may be a vertex further along o's
      // link, which a route stays along to get there.
      let w = o.to;
      const on = shape.shared ? out[w].find((e) => e.link === o.link && e.to !== w) : undefined;
      if (on && rnd() < 0.5) w = on.to;
      const o2 = out[w][Math.floor(rnd() * out[w].length)];
      sequences.push({ id: s + 1, steps: [{ at: v, from: i.link, to: o.link }, { at: w, from: o.link, to: o2.link }], cost: rnd() < 0.5 ? -1 : 200 });
    }
    const dead = new Set([at(0, 0), at(6, 6), at(3, 3)]);
    const vertexExtra = points.map((_, v) => [dead.has(v) ? 1 : 0]);
    const input = { points, edges, transitions, sequences, vertexExtra, turnBack: { place: 2, mask: 1 }, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
    const file = await writeGraph(input);
    for (const levels of [1, 2, 3]) {
      const ch = await writeHierarchy(input, file, { levels, core: 4 });
      for (let n = 0; n < 6; n++) {
        const a = Math.floor(rnd() * points.length), b = Math.floor(rnd() * points.length);
        const want = cheapest({ ...input, mayTurnBack: (v) => dead.has(v) }, a, b);
        const over = await (await open(file)).route(points[a], points[b]);
        assert.equal(over.found ? over.cost : null, want, `seed ${seed}, ${a} → ${b}, over the network`);
        const graph = await open(file);
        const hierarchy = await RoutingHierarchy.open(new Blob([ch]), graph);
        const radius = [Infinity, levels > 1 ? Infinity : 2000, levels > 2 ? Infinity : 2000];
        const through = await hierarchy.route(points[a], points[b], { radius });
        assert.equal(through.found ? through.cost : null, want, `seed ${seed}, ${a} → ${b}, through a hierarchy over ${levels} level(s)`);
        if (through.found) {
          // Told as the network's edges, each with its place, end to end.
          for (const [i, e] of through.edges.entries()) {
            assert.ok(e.index >= 0);
            if (i > 0) assert.equal(through.edges[i - 1].to === e.from || through.edges[i - 1].points[1].join() === e.points[0].join(), true);
          }
        }
      }
    }
  }
});

test("a hierarchy has its edges' ends only over a network with rules, and places always", async () => {
  const { points, edges, at } = grid(4);
  const plain = { points, edges: edges.map(({ link: _, ...e }) => e), precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
  const plainFile = await writeGraph(plain);
  const h = await RoutingHierarchy.open(new Blob([await writeHierarchy(plain, plainFile, { levels: 1, core: 2 })]), await open(plainFile));
  assert.deepEqual([h.params.ends, h.params.places, h.params.edgeWidth, h.params.turnBack], [false, true, 6, null]);
  const r = await h.route(points[at(0, 0)], points[at(3, 3)], { radius: [Infinity, 2000, 2000] });
  assert.equal(r.found, true);
  const linked = { ...plain, edges };
  const linkedFile = await writeGraph(linked);
  const hl = await RoutingHierarchy.open(new Blob([await writeHierarchy(linked, linkedFile, { levels: 1, core: 2 })]), await open(linkedFile));
  assert.deepEqual([hl.params.ends, hl.params.edgeWidth], [true, 10]);
});

test("a line file draws a route along its edges, over the network and through a hierarchy", async () => {
  const { points, edges, at } = grid();
  const input = { points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
  const file = await writeGraph(input);
  // Each street bends twice: a third of the way from its west or south end a
  // little to one side, two thirds of the way to the other, the same street
  // both ways, so an edge's points are the other way's reversed; named by its
  // row or column, with its level in the item's head.
  const lines = edges.map((e) => {
    const [lo, hi] = e.from < e.to ? [e.from, e.to] : [e.to, e.from];
    const [p, q] = [points[lo], points[hi]];
    const side = p[1] === q[1] ? [0, 0.0005] : [0.0005, 0];
    const bends = [
      [p[0] + (q[0] - p[0]) / 3 + side[0], p[1] + (q[1] - p[1]) / 3 + side[1]],
      [p[0] + ((q[0] - p[0]) * 2) / 3 - side[0], p[1] + ((q[1] - p[1]) * 2) / 3 - side[1]],
    ];
    const name = p[1] === q[1] ? `row ${Math.round((p[1] - 35.65) / 0.003)}` : `column ${Math.round((p[0] - 139.7) / 0.003)}`;
    return { points: e.from < e.to ? bends : bends.reverse(), attributes: [name, null], head: [e.level] };
  });
  const lf = await writeLines(input, file, lines, { head: 2 });
  const lfFull = await writeLines(input, file, lines, { head: 2, reverse: false });
  assert.ok(lf.length < lfFull.length, "naming the reverse's item is smaller");
  const ch = await writeHierarchy(input, file, { levels: 2, core: 4 });
  // East and north, whose edges own their items, and back, whose edges name
  // the other way's.
  for (const [via, a, b] of [
    ["network", at(0, 0), at(6, 5)],
    ["network", at(6, 5), at(0, 0)],
    ["hierarchy", at(0, 0), at(6, 5)],
    ["hierarchy", at(6, 5), at(0, 0)],
  ]) {
    for (const bytes of [lf, lfFull]) {
      const graph = await open(file);
      const lineFile = await RoutingLines.open(new Blob([bytes]), graph);
      const route =
        via === "network"
          ? await graph.route(points[a], points[b])
          : await (await RoutingHierarchy.open(new Blob([ch]), graph)).route(points[a], points[b], { radius: [Infinity, Infinity, 2000] });
      assert.equal(route.found, true);
      const { line, edges: named } = await lineFile.follow(route.edges);
      // Two points between each edge's ends, so three times as many and one.
      assert.equal(line.length, route.edges.length * 3 + 1);
      assert.equal(named.length, route.edges.length);
      const near = (p, q) => Math.abs(p[0] - q[0]) < 2e-6 && Math.abs(p[1] - q[1]) < 2e-6;
      route.edges.forEach((e, i) => {
        const j = edges.findIndex((x) => x.cost === e.cost && near(points[x.from], e.points[0]) && near(points[x.to], e.points[1]));
        assert.deepEqual(named[i].attributes, lines[j].attributes);
        assert.deepEqual(named[i].head.slice(1), lines[j].head);
        assert.equal(named[i].at, i * 3);
        // In the edge's own order, whichever way its item was written.
        assert.ok(near(line[named[i].at + 1], lines[j].points[0]) && near(line[named[i].at + 2], lines[j].points[1]), `edge ${j}'s line`);
      });
    }
  }
  // Bound to its network: another network's is refused.
  const other = await writeGraph({ ...input, points: points.map(([x, y]) => [x + 0.01, y]) });
  await assert.rejects(RoutingLines.open(new Blob([lf]), await open(other)), /not bound/);
});

test("a route through several points is its legs joined", async () => {
  const { points, edges, at } = grid();
  const file = await writeGraph({ points, edges, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE });
  const graph = await open(file);
  const stops = [at(0, 0), at(6, 0), at(6, 6), at(0, 6)];
  const r = await routeThrough(graph, stops.map((v) => points[v]));
  assert.equal(r.found, true);
  assert.equal(r.legs.length, 3);
  assert.equal(r.cost, r.legs.reduce((n, l) => n + l.cost, 0));
  assert.equal(r.edges.length, r.legs.reduce((n, l) => n + l.edges.length, 0));
  // Each leg starts where the one before ended, listed once.
  assert.equal(r.line.length, r.legs.reduce((n, l) => n + l.line.length, 0) - 2);
  assert.deepEqual(r.starts.map((s) => s.edge), [0, r.legs[0].edges.length, r.legs[0].edges.length + r.legs[1].edges.length]);
  // A leg with no route says which.
  const none = await routeThrough(graph, [points[at(0, 0)], [0, 0]]);
  assert.equal(none.found, false);
  assert.equal(none.leg, 0);
  await assert.rejects(routeThrough(graph, [points[0]]), RangeError);
});

test("a transition the file says adds 0 is weighed too, and legs go through a hierarchy", async () => {
  const { points, edges, at } = grid();
  const x = at(3, 3);
  const transitions = [{ at: x, from: linkOf(edges, at(3, 2), x), to: linkOf(edges, x, at(3, 4)), cost: 0 }];
  const input = { points, edges, transitions, precisions: [4, 5, 6], cost: "ds", metadata: SOURCE };
  const file = await writeGraph(input);
  const [a, b] = [at(3, 0), at(3, 6)];
  const asked = [];
  const r = await (await open(file)).route(points[a], points[b], { transitions: { cost: (added) => (asked.push(added), 900) } });
  assert.ok(asked.includes(0));
  assert.equal(r.cost, cheapest({ ...input, transitions: [{ ...transitions[0], cost: 900 }] }, a, b));
  // Legs through a hierarchy, joined, cost what each costs over the network.
  const ch = await writeHierarchy(input, file, { levels: 2, core: 4 });
  const graph = await open(file);
  const h = await RoutingHierarchy.open(new Blob([ch]), graph);
  const stops = [at(0, 0), at(6, 6), at(0, 6)];
  const through = await routeThrough(h, stops.map((v) => points[v]), { radius: [Infinity, Infinity, 2000] });
  assert.equal(through.found, true);
  assert.equal(through.cost, cheapest(input, stops[0], stops[1]) + cheapest(input, stops[1], stops[2]));
});
