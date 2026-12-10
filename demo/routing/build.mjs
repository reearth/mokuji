// Writes roads.mokuji, a graph-cells file, and roads-ch.mokuji, contraction
// hierarchies over it (PROFILES.md), from graph.py's roads.json, with the
// library's own writers (mokuji/routing).
//
//   node build.mjs roads.json roads.mokuji roads-ch.mokuji
//
// The source is segments.jsonl, beside this script, as fetch-roads.sh
// fetched it and its .source record says.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { writeGraph, writeHierarchy } from "../../js/dist/routing/index.js";

const [inPath, outPath, chPath] = process.argv.slice(2);
if (!inPath || !outPath || !chPath) {
  console.error("usage: node build.mjs roads.json roads.mokuji roads-ch.mokuji");
  process.exit(2);
}
const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const segments = here("segments.jsonl");
const record = JSON.parse(readFileSync(`${segments}.source`, "utf8"));
const source = {
  contentHash: "sha2-256:" + createHash("sha256").update(readFileSync(segments)).digest("hex"),
  uri: record.uri,
  ...(record.modified ? { modified: record.modified } : {}),
  ...(record.retrieved ? { retrieved: record.retrieved } : {}),
};
const LICENSE = { license: "ODbL-1.0", attribution: "© OpenStreetMap contributors, Overture Maps Foundation" };

const { points, edges } = JSON.parse(readFileSync(inPath, "utf8"));
const input = {
  points,
  edges: edges.map(([from, to, cost, level]) => ({ from, to, cost, level })),
  // Main roads in geohash-5 cells, the rest in geohash-6.
  precisions: [5, 6],
  cost: "ds",
  metadata: { sources: [source], ...LICENSE },
};
const t0 = performance.now();
const network = await writeGraph(input);
writeFileSync(outPath, network);
const t1 = performance.now();
// Over both levels, every road: a search reads roads-ch.mokuji alone, and
// opens roads.mokuji only to check that the two belong together.
const ch = await writeHierarchy(input, network, { levels: 2, precision: 6, core: 2000, metadata: { sources: [source], ...LICENSE } });
writeFileSync(chPath, ch);
console.log(
  JSON.stringify({
    vertices: points.length,
    edges: edges.length,
    bytes: network.length,
    chBytes: ch.length,
    seconds: +((t1 - t0) / 1000).toFixed(1),
    chSeconds: +((performance.now() - t1) / 1000).toFixed(1),
  }),
);
