// Writes a graph-cells file (PROFILES.md) from vertices and edges.

import { cellsAround, geohash } from "../query.js";
import { MokujiBuilder, encodeMetadata, writeParams } from "../writer.js";
import type { Metadata } from "../writer.js";
import { PROFILE, RoutingError, metres } from "./profile.js";
import type { CostUnit, LonLat } from "./profile.js";

/** One directed edge. A road driven both ways is two. */
export interface EdgeInput {
  /** The vertex it leaves, by its place in `points`. */
  from: number;
  /** The vertex it goes to. */
  to: number;
  /** A non-negative integer, in the graph's `cost` unit. */
  cost: number;
  /** The level it is at: 0 for the roads a long route keeps to. */
  level: number;
  /** Integers the application adds after the profile's three, as many for
   * every edge. */
  extra?: number[];
}

/** What a graph-cells file is written from. */
export interface GraphInput {
  /** The vertices' points. */
  points: LonLat[];
  /** Integers the application adds after a vertex's point, as many for every
   * vertex, in the order of `points`. */
  vertexExtra?: number[][];
  edges: EdgeInput[];
  /** The geohash length of each level's cells, 1 to 12; one to ten levels. */
  precisions: number[];
  /** The unit of the edges' costs. */
  cost: CostUnit;
  /** The bits of a key that number a vertex within its cell: 20 unless given. */
  localBits?: number;
  /** The rest of the metadata. The tokenizer is `identity` and the profile
   * graph-cells, whatever this says. */
  metadata: Omit<Metadata, "tokenizerId" | "profile">;
}

const isInt = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x);

/** Where a network's vertices go in its graph-cells file: what the writers of
 * the file and of a hierarchy over it both need, so that they agree on every
 * key. Checks the input, and refuses what cannot be written. */
export function layout(input: GraphInput) {
  const { points, edges, precisions, cost } = input;
  const localBits = input.localBits ?? 20;
  const refuse = (what: string): never => {
    throw new RoutingError(what);
  };
  if (precisions.length < 1 || precisions.length > 10 || !precisions.every((p) => isInt(p) && p >= 1 && p <= 12)) {
    refuse("precisions are one to ten geohash lengths, each 1 to 12");
  }
  if (!isInt(localBits) || localBits < 1 || localBits > 32) refuse("localBits is 1 to 32");
  if (cost !== "ds" && cost !== "dm") refuse(`cost is ds or dm: ${cost}`);
  // A file with no term cannot be written (mokuji builds none).
  if (!edges.length) refuse("a graph of no edges has no cells");
  const vertexExtra = input.vertexExtra ?? points.map(() => []);
  if (vertexExtra.length !== points.length) refuse("vertexExtra is not one for each point");
  const vertexWidth = 2 + (vertexExtra[0]?.length ?? 0);
  if (!vertexExtra.every((x) => x.length === vertexWidth - 2 && x.every(isInt))) refuse("vertexExtra is not as many integers for every vertex");
  const edgeWidth = 3 + (edges[0]?.extra?.length ?? 0);
  for (const e of edges) {
    if (!isInt(e.from) || !isInt(e.to) || e.from < 0 || e.to < 0 || e.from >= points.length || e.to >= points.length) {
      refuse(`an edge names no vertex: ${e.from} → ${e.to}`);
    }
    if (!isInt(e.cost) || e.cost < 0) refuse(`an edge's cost is not a non-negative integer: ${e.cost}`);
    if (!isInt(e.level) || e.level < 0 || e.level >= precisions.length) refuse(`an edge's level is not one of the file's: ${e.level}`);
    if ((e.extra?.length ?? 0) !== edgeWidth - 3 || !(e.extra ?? []).every(isInt)) refuse("edges do not all have as many integers of extra");
  }

  // Points as written, in millionths of a degree; a vertex's cell is the one
  // its point as written is in, so that the point is in its cell.
  const written = points.map(([lon, lat]) => {
    if (!(Math.abs(lon) <= 180 && Math.abs(lat) <= 90)) refuse(`a point is not on the earth: ${lon}, ${lat}`);
    return [Math.round(lon * 1e6), Math.round(lat * 1e6)] as const;
  });
  const at = (v: number): LonLat => [written[v]![0] / 1e6, written[v]![1] / 1e6];

  // The cells, per level, and the documents in term order.
  const levelsOf = points.map(() => new Set<number>());
  for (const e of edges) {
    levelsOf[e.from]!.add(e.level);
    levelsOf[e.to]!.add(e.level);
  }
  const cellOf = (v: number, level: number) => `${level}${geohash(at(v)[1], at(v)[0], precisions[level]!)}`;
  const members = new Map<string, number[]>();
  points.forEach((_, v) => {
    for (const level of [...levelsOf[v]!].sort((x, y) => x - y)) {
      const term = cellOf(v, level);
      (members.get(term) ?? members.set(term, []).get(term)!).push(v);
    }
  });
  // Terms are ASCII, so their order as strings is their order as bytes.
  const terms = [...members.keys()].sort();
  const docOf = new Map(terms.map((t, d) => [t, d]));
  const unit = 2 ** localBits;
  const placeAt = new Map<string, number>(); // `${level}:${v}` → place in its cell
  for (const t of terms) {
    const vs = members.get(t)!;
    if (vs.length > unit) refuse(`a cell has ${vs.length} vertices; ${localBits} bits number ${unit}`);
    vs.forEach((v, i) => placeAt.set(`${t[0]}:${v}`, i));
  }
  const key = (level: number, v: number) => docOf.get(cellOf(v, level))! * unit + placeAt.get(`${level}:${v}`)!;
  if ((terms.length - 1) * unit + unit - 1 >= 2 ** 53) refuse("keys pass 2^53; fewer local bits would do");

  return { written, at, levelsOf, members, terms, docOf, placeAt, key, unit, localBits, vertexWidth, edgeWidth, vertexExtra };
}

/** The file, with `cost-per-km` the most the edges allow (PROFILES.md): every
 * edge costs at least its ends' distance times it. Left out when an edge
 * between two points costs nothing. Edges keep their order within a cell. */
export async function writeGraph(input: GraphInput): Promise<Uint8Array> {
  const { edges, precisions, cost } = input;
  const { written, at, levelsOf, members, terms, docOf, placeAt, key, localBits, vertexWidth, edgeWidth, vertexExtra } = layout(input);
  const cellOf = (v: number, level: number) => `${level}${geohash(at(v)[1], at(v)[0], precisions[level]!)}`;

  // The edges leaving each cell's vertices, at the cell's level.
  const leaving = new Map<string, EdgeInput[]>();
  for (const e of edges) {
    const t = cellOf(e.from, e.level);
    (leaving.get(t) ?? leaving.set(t, []).get(t)!).push(e);
  }

  let perKm = Infinity;
  for (const e of edges) {
    const m = metres(at(e.from), at(e.to));
    if (m > 0) perKm = Math.min(perKm, (e.cost * 1000) / m);
  }
  // Rounded down, and a hair below, so that rounding in another reader's
  // distance cannot put an edge under the bound.
  const costPerKm = Number.isFinite(perKm) ? Math.floor(perKm * (1 - 1e-9)) : 0;

  const builder = new MokujiBuilder({ docsPerPayloadBlock: 1 });
  terms.forEach((t, d) => {
    const level = Number(t[0]);
    const vs = members.get(t)!;
    const n: number[] = [];
    const u: number[] = [];
    vs.forEach((v, i) => {
      n.push(written[v]![0], written[v]![1], ...vertexExtra[v]!);
      for (const other of [...levelsOf[v]!].sort((x, y) => x - y)) if (other !== level) u.push(i, key(other, v));
    });
    const e: number[] = [];
    for (const x of leaving.get(t) ?? []) e.push(placeAt.get(`${level}:${x.from}`)!, key(level, x.to), x.cost, ...(x.extra ?? []));
    const [lon, lat] = at(vs[0]!);
    const r = cellsAround(lat, lon, precisions[level]!)
      .slice(1)
      .flatMap((g) => {
        const doc = docOf.get(`${level}${g}`);
        return doc === undefined ? [] : [doc];
      });
    const id = builder.addDocument(JSON.stringify({ n, e, u, r }));
    if (id !== d) throw new Error(`document ${id} written as ${d}`);
    builder.addPosting(t, d);
  });

  const levelStarts = precisions.map((_, level) => {
    const first = terms.findIndex((t) => Number(t[0]) >= level);
    return first < 0 ? terms.length : first;
  });
  const params: Record<string, number | string | number[]> = {
    precisions,
    "level-starts": levelStarts,
    "local-bits": localBits,
    "vertex-width": vertexWidth,
    "edge-width": edgeWidth,
    cost,
  };
  if (costPerKm > 0) params["cost-per-km"] = costPerKm;
  const metadata = input.metadata;
  return builder.finish(
    encodeMetadata({
      ...metadata,
      generatorParams: { ...writeParams({ docsPerPayloadBlock: 1 }), ...(metadata.generatorParams ?? {}) },
      tokenizerId: "identity",
      profile: { id: PROFILE, params },
    }),
  );
}
