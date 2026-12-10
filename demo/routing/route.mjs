// Routes between stations around 和光市 over roads.mokuji and roads-ch.mokuji,
// by mokuji/routing, checked against Dijkstra over the whole graph in memory.
//
//   node route.mjs                    the table in README.md
//   node route.mjs --sample 60        60 random pairs, against the quickest
//   node route.mjs --figure out.json  what a search by the hierarchy from
//                                     和光市 to 成増 reads, for figure.py
//
// Every search opens the files afresh, so that each counts its own reads.

import { openAsBlob, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { geohash } from "../../js/dist/index.js";
import { RoutingGraph, RoutingHierarchy, metres } from "../../js/dist/routing/index.js";

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const ROADS = here("roads.mokuji");
const CH = here("roads-ch.mokuji");
const NEAR = 1500; // metres of streets around each end, with levels
export const STATIONS = {
  和光市: [139.6123, 35.7881],
  成増: [139.6314, 35.7776],
  朝霞台: [139.5866, 35.814],
  志木: [139.5806, 35.8367],
  練馬: [139.6542, 35.7377],
  赤羽: [139.7209, 35.7778],
};
const ROUTES = [
  ["和光市", "成増"],
  ["和光市", "朝霞台"],
  ["和光市", "志木"],
  ["和光市", "練馬"],
  ["和光市", "赤羽"],
  ["志木", "赤羽"],
];

/** The quickest time from the vertex nearest `a` to the one nearest `b`, over
 * the whole graph in memory. */
function dijkstra({ points, edges }, from, to) {
  const nearest = (p) => {
    let best = 0;
    for (let v = 1; v < points.length; v++) if (metres(p, points[v]) < metres(p, points[best])) best = v;
    return best;
  };
  const out = points.map(() => []);
  for (const [a, b, t] of edges) out[a].push([b, t]);
  const [a, b] = [nearest(from), nearest(to)];
  // Costs are whole tenths of a second, so a queue of buckets by cost is
  // Dijkstra's without a heap.
  const dist = new Float64Array(points.length).fill(Infinity);
  const buckets = new Map([[0, [a]]]);
  dist[a] = 0;
  for (let d = 0; buckets.size; d++) {
    const vs = buckets.get(d);
    if (!vs) continue;
    buckets.delete(d);
    for (const v of vs) {
      if (dist[v] < d) continue;
      if (v === b) return d;
      for (const [w, t] of out[v]) {
        if (d + t < dist[w]) {
          dist[w] = d + t;
          (buckets.get(d + t) ?? buckets.set(d + t, []).get(d + t)).push(w);
        }
      }
    }
  }
  return null;
}

async function search(from, to, { radius = [], prefetch = false, hierarchy = false } = {}) {
  const graph = await RoutingGraph.open(await openAsBlob(ROADS));
  const ch = hierarchy ? await RoutingHierarchy.open(await openAsBlob(CH), graph) : null;
  graph.index.resetStats();
  ch?.index.resetStats();
  const route = ch ? await ch.route(from, to, { radius, prefetch }) : await graph.route(from, to, { radius, prefetch });
  const bytes = graph.index.stats.bytes + (ch?.index.stats.bytes ?? 0);
  return { route, graph, ch, kb: Math.round(bytes / 1024) };
}

const min = (tenths) => (tenths / 600).toFixed(1);
const cols = (r) => `${r.route.rounds}, ${r.route.cellsRead}, ${r.kb}`;

async function table(network) {
  console.log("| Route | Straight line | Quickest | Cells only: rounds, cells, KB | With the ring | With levels | Levels and the ring | Levels' route | Hierarchy: rounds, cells, KB |");
  console.log("|---|---|---|---|---|---|---|---|---|");
  for (const [a, b] of ROUTES) {
    const [from, to] = [STATIONS[a], STATIONS[b]];
    const quickest = dijkstra(network, from, to);
    const cells = await search(from, to);
    const ring = await search(from, to, { prefetch: true });
    const levels = await search(from, to, { radius: [Infinity, NEAR] });
    const both = await search(from, to, { radius: [Infinity, NEAR], prefetch: true });
    // The hierarchy is over both levels, every road, so it takes no radius.
    const ch = await search(from, to, { hierarchy: true });
    for (const r of [cells, ring, ch]) if (r.route.cost !== quickest) throw new Error(`${a} → ${b}: ${r.route.cost}, not the quickest ${quickest}`);
    const off = levels.route.cost === quickest ? "" : ` (+${(((levels.route.cost - quickest) / quickest) * 100).toFixed(1)}%)`;
    const km = (metres(from, to) / 1000).toFixed(1);
    console.log(`| ${a} → ${b} | ${km} km | ${min(quickest)} min | ${cols(cells)} | ${cols(ring)} | ${cols(levels)} | ${cols(both)} | ${min(levels.route.cost)} min${off} | ${cols(ch)} |`);
  }
}

async function sample(network, count) {
  // A fixed sequence, so that a rerun draws the same pairs.
  let seed = 1;
  const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  const [w, s, e, n] = [139.53, 35.72, 139.72, 35.85];
  const at = () => [w + random() * (e - w), s + random() * (n - s)];
  const ways = { levels: { radius: [Infinity, NEAR], prefetch: true }, hierarchy: { hierarchy: true } };
  const seen = Object.fromEntries(Object.keys(ways).map((k) => [k, { off: [], rounds: [], kb: [] }]));
  for (let i = 0; i < count; i++) {
    const [from, to] = [at(), at()];
    const quickest = dijkstra(network, from, to);
    for (const [name, how] of Object.entries(ways)) {
      const r = await search(from, to, how);
      if (quickest === null || !r.route.found) throw new Error(`${name}: no route from ${from} to ${to}`);
      seen[name].off.push(quickest ? (r.route.cost - quickest) / quickest : 0);
      seen[name].rounds.push(r.route.rounds);
      seen[name].kb.push(r.kb);
    }
  }
  const median = (xs) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)];
  const span = (xs) => [Math.min(...xs), median(xs), Math.max(...xs)];
  for (const [name, { off, rounds, kb }] of Object.entries(seen)) {
    const within = (f) => off.filter((x) => x <= f + 1e-12).length;
    console.log(
      name,
      JSON.stringify({
        pairs: count,
        quickest: within(0),
        within1pct: within(0.01) - within(0),
        within10pct: within(0.1) - within(0.01),
        more: count - within(0.1),
        worstPct: +(Math.max(...off) * 100).toFixed(1),
        rounds: span(rounds),
        kb: span(kb),
      }),
    );
  }
}

async function figure(out) {
  const { route, graph, ch } = await search(STATIONS["和光市"], STATIONS["成増"], { hierarchy: true });
  if (graph.cells.size) throw new Error("the search read roads.mokuji: the figure draws the hierarchy's cells alone");
  // A cell by the geohash of any of its vertices; the core is no cell.
  const named = (p) => geohash(p[1] / 1e6, p[0] / 1e6, ch.params.precision);
  const read = [...ch.cells].filter(([doc, cell]) => doc !== ch.core && cell.p.length).map(([, cell]) => named(cell.p));
  // Every cell of the file, for the figure to count those in its window.
  const all = [];
  const docs = Array.from({ length: ch.core }, (_, d) => d);
  for (const text of await ch.index.payloadSpan(docs)) {
    const { p } = JSON.parse(text);
    if (p.length) all.push(named(p));
  }
  const figure = { precision: ch.params.precision, read: read.sort(), cells: all.sort(), line: route.line, rounds: route.rounds, cost: route.cost };
  writeFileSync(out, JSON.stringify(figure));
}

const args = process.argv.slice(2);
const network = JSON.parse(readFileSync(here("roads.json"), "utf8"));
if (args[0] === "--sample") await sample(network, Number(args[1] ?? 60));
else if (args[0] === "--figure") await figure(args[1]);
else await table(network);
