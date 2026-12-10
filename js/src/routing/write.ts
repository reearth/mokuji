// Writes a graph-cells file (PROFILES.md) from vertices and edges.

import { geohash } from "../query.js";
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
  /** Coarse cells where few vertices are: for each level, a geohash length
   * from 1 to its precision (the same, for none), and the most vertices of
   * a level a coarse cell holds. A level's vertices in a cell of its coarse
   * length are in that one cell where they number `most` or fewer, so that
   * a sparse place is a few documents and not many. A hierarchy over the
   * file cannot be written. */
  coarse?: { precisions: number[]; most: number };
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
  const coarsePrecisions = input.coarse?.precisions ?? precisions;
  const most = input.coarse?.most ?? 0;
  if (coarsePrecisions.length !== precisions.length || !coarsePrecisions.every((c, level) => isInt(c) && c >= 1 && c <= precisions[level]!)) {
    refuse("coarse precisions are one for each level, each 1 to its precision");
  }
  if (!isInt(most) || most < 0) refuse(`coarse.most is a count: ${most}`);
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
  // A level's vertices in each coarse cell, counted where it has coarse cells.
  const coarseTerm = (v: number, level: number) => `${level}${geohash(at(v)[1], at(v)[0], coarsePrecisions[level]!)}`;
  const inCoarse = new Map<string, number>();
  points.forEach((_, v) => {
    for (const level of levelsOf[v]!) {
      if (coarsePrecisions[level] !== precisions[level]) inCoarse.set(coarseTerm(v, level), (inCoarse.get(coarseTerm(v, level)) ?? 0) + 1);
    }
  });
  const cellOf = (v: number, level: number) => {
    if (coarsePrecisions[level] !== precisions[level] && inCoarse.get(coarseTerm(v, level))! <= most) return coarseTerm(v, level);
    return `${level}${geohash(at(v)[1], at(v)[0], precisions[level]!)}`;
  };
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

  // The document holding a point's cell of a level's precision, if any: its
  // own, or the coarse cell's.
  const docAt = (lon: number, lat: number, level: number) =>
    docOf.get(`${level}${geohash(lat, lon, precisions[level]!)}`) ?? docOf.get(`${level}${geohash(lat, lon, coarsePrecisions[level]!)}`);

  return { written, at, levelsOf, members, terms, docOf, docAt, cellOf, placeAt, key, unit, localBits, vertexWidth, edgeWidth, vertexExtra, coarsePrecisions };
}

/** A geohash cell's size in degrees, [longitude, latitude]. */
function sizeOf(precision: number): [number, number] {
  const lonBits = Math.ceil((precision * 5) / 2);
  return [360 / 2 ** lonBits, 180 / 2 ** (precision * 5 - lonBits)];
}

/** A geohash cell's bounds, [west, south, east, north]. */
function boundsOf(cell: string): [number, number, number, number] {
  let x0 = -180, x1 = 180, y0 = -90, y1 = 90, even = true;
  for (const ch of cell) {
    const bits = "0123456789bcdefghjkmnpqrstuvwxyz".indexOf(ch);
    for (let b = 4; b >= 0; b--) {
      const on = (bits >> b) & 1;
      if (even) {
        const mid = (x0 + x1) / 2;
        if (on) x0 = mid;
        else x1 = mid;
      } else {
        const mid = (y0 + y1) / 2;
        if (on) y0 = mid;
        else y1 = mid;
      }
      even = !even;
    }
  }
  return [x0, y0, x1, y1];
}

/** The file, with `cost-per-km` the most the edges allow (PROFILES.md): every
 * edge costs at least its ends' distance times it. Left out when an edge
 * between two points costs nothing. Edges keep their order within a cell. */
export async function writeGraph(input: GraphInput): Promise<Uint8Array> {
  const { edges, precisions, cost } = input;
  const { written, at, levelsOf, members, terms, docAt, cellOf, placeAt, key, localBits, vertexWidth, edgeWidth, vertexExtra, coarsePrecisions } = layout(input);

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
    // The cells around it: of its level's precision, those holding the
    // cells next to it all round (for a coarse cell, all along its sides).
    const [x0, y0, x1, y1] = boundsOf(t.slice(1));
    const [sizeLon, sizeLat] = sizeOf(precisions[level]!);
    const nx = Math.round((x1 - x0) / sizeLon), ny = Math.round((y1 - y0) / sizeLat);
    const around = new Set<number>();
    const ring = (i: number, j: number) => {
      const y = y0 + (j + 0.5) * sizeLat;
      if (y < -90 || y > 90) return;
      const doc = docAt(((((x0 + (i + 0.5) * sizeLon + 180) % 360) + 360) % 360) - 180, y, level);
      if (doc !== undefined && doc !== d) around.add(doc);
    };
    // Round the sides only, not across the inside.
    for (let i = -1; i <= nx; i++) {
      ring(i, -1);
      ring(i, ny);
    }
    for (let j = 0; j < ny; j++) {
      ring(-1, j);
      ring(nx, j);
    }
    const r = [...around].sort((a, b) => a - b);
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
    ...(coarsePrecisions.some((c, level) => c !== precisions[level]) ? { "coarse-precisions": coarsePrecisions } : {}),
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
