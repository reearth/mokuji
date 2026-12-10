// Writes a graph-ch file (PROFILES.md): contraction hierarchies over the
// first levels of a graph-cells network, bound to that network's file.

import { MokujiIndex } from "../mokuji.js";
import { geohash } from "../query.js";
import { MokujiBuilder, encodeMetadata, writeParams } from "../writer.js";
import type { Metadata } from "../writer.js";
import { HIERARCHY_PROFILE, RoutingError, paramsOf } from "./profile.js";
import { layout, writeGraph } from "./write.js";
import type { EdgeInput, GraphInput } from "./write.js";

/** How a hierarchy is built. */
export interface HierarchyOptions {
  /** How many of the network's levels, from 0, it is over: 1 unless given. */
  levels?: number;
  /** The geohash length of its cells: 5 unless given. */
  precision?: number;
  /** How many vertices are left uncontracted, the core, which a long search
   * reads whole: 2,000 unless given, or every vertex in a network smaller. */
  core?: number;
  /** The metadata, but for the source the network is, which is added. The
   * tokenizer is `identity` and the profile graph-ch, whatever this says. */
  metadata?: Omit<Metadata, "tokenizerId" | "profile" | "sources"> & { sources?: Metadata["sources"] };
  /** The application's weight of an edge of the upper levels, its place in
   * `input.edges` given: an integer no less than its cost, or null to leave
   * it out. With it, the hierarchy is over weights (`costs: weighed`), and a
   * search through it needs rules that weigh the levels below alike. */
  weigh?: (edge: EdgeInput, index: number) => number | null;
}

/** Records an unpack document holds before the next is begun; a vertex's are
 * never split. A path reads a few of them in each cell it crosses. */
const UNPACK_RECORDS = 256;

/** How far a witness search goes before it gives up and the shortcut is kept,
 * which is never wrong, only larger. */
const WITNESS_SETTLED = 500;

/** A binary heap of [priority, value], least first. */
class Heap {
  private items: [number, number][] = [];
  get size(): number {
    return this.items.length;
  }
  peek(): [number, number] | undefined {
    return this.items[0];
  }
  push(item: [number, number]): void {
    const a = this.items;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (a[parent]![0] <= item[0]) break;
      a[i] = a[parent]!;
      i = parent;
    }
    a[i] = item;
  }
  pop(): [number, number] {
    const a = this.items;
    const top = a[0]!;
    const last = a.pop()!;
    if (a.length) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        if (l >= a.length) break;
        const r = l + 1;
        const c = r < a.length && a[r]![0] < a[l]![0] ? r : l;
        if (a[c]![0] >= last[0]) break;
        a[i] = a[c]!;
        i = c;
      }
      a[i] = last;
    }
    return top;
  }
}

async function sha256(bytes: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new RoutingError("hashing the network file needs WebCrypto (crypto.subtle)");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A hierarchy over the network `input` describes, bound to `network`, the
 * graph-cells file `writeGraph` wrote from the same input. */
export async function writeHierarchy(input: GraphInput, network: Uint8Array, options: HierarchyOptions = {}): Promise<Uint8Array> {
  const levels = options.levels ?? 1;
  const precision = options.precision ?? 5;
  const refuse = (what: string): never => {
    throw new RoutingError(what);
  };
  if (!Number.isInteger(levels) || levels < 1 || levels > input.precisions.length) refuse(`levels is 1 to the network's ${input.precisions.length}`);
  if (!Number.isInteger(precision) || precision < 1 || precision > 12) refuse("precision is 1 to 12");
  if (options.core !== undefined && !(Number.isInteger(options.core) && options.core >= 0)) refuse(`core is a count of vertices: ${options.core}`);
  if (input.coarse && input.coarse.precisions.some((c, level) => c !== input.precisions[level])) refuse("a hierarchy over a network with coarse cells is not supported");
  const { at, levelsOf, key } = layout(input);
  // The file given has to be the one this input writes, cell for cell: its
  // keys, points and costs are the ones the hierarchy is built over. Its
  // payloads are compared, not its bytes, which a deflate on another runtime
  // may write differently.
  const networkIndex = await MokujiIndex.open(new Blob([new Uint8Array(network)]));
  paramsOf(networkIndex);
  const fresh = await MokujiIndex.open(new Blob([new Uint8Array(await writeGraph(input))]));
  const docs = Array.from({ length: fresh.numDocs }, (_, d) => d);
  let same = networkIndex.numDocs === fresh.numDocs && JSON.stringify(networkIndex.profile) === JSON.stringify(fresh.profile);
  if (same) {
    const [given, wanted] = await Promise.all([networkIndex.payloadSpan(docs), fresh.payloadSpan(docs)]);
    same = given.every((text, d) => text === wanted[d]);
  }
  if (!same) refuse("the network file was not written from this input");
  if (networkIndex.digest === null) refuse("the network file has no digest to bind to");

  // The hierarchy's vertices, those of the upper levels, by their place in
  // `input.points`; each named by its key at the first upper level it is at.
  const upper = (v: number) => [...levelsOf[v]!].filter((l) => l < levels).sort((a, b) => a - b);
  const vertices = input.points.map((_, v) => v).filter((v) => upper(v).length > 0);
  const index = new Map(vertices.map((v, i) => [v, i]));
  const n = vertices.length;
  const name = (i: number) => key(upper(vertices[i]!)[0]!, vertices[i]!);

  // Edges, original and shortcut, by id.
  const from: number[] = [];
  const to: number[] = [];
  const cost: number[] = [];
  const child1: number[] = []; // -1 for an original edge
  const child2: number[] = [];
  const middle: number[] = [];
  const level: number[] = []; // an original edge's network level
  const original: number[] = []; // its place in input.edges
  const out: number[][] = Array.from({ length: n }, () => []);
  const into: number[][] = Array.from({ length: n }, () => []);
  const add = (a: number, b: number, c: number, c1: number, c2: number, mid: number, lvl: number, orig: number) => {
    const id = from.length;
    from.push(a);
    to.push(b);
    cost.push(c);
    child1.push(c1);
    child2.push(c2);
    middle.push(mid);
    level.push(lvl);
    original.push(orig);
    out[a]!.push(id);
    into[b]!.push(id);
    return id;
  };
  input.edges.forEach((e, j) => {
    // A loop is never on a cheapest path.
    if (e.level >= levels || e.from === e.to) return;
    const w = options.weigh ? options.weigh(e, j) : e.cost;
    if (w === null) return;
    if (!(Number.isSafeInteger(w) && w >= e.cost)) refuse(`edge ${j} weighed ${w}, not an integer no less than its cost ${e.cost}`);
    add(index.get(e.from)!, index.get(e.to)!, w, -1, -1, -1, e.level, j);
  });

  const contracted = new Uint8Array(n);
  const rank = new Float64Array(n).fill(Infinity);

  // The cheapest cost from `a` to each of `targets` without passing `skip`,
  // as far as `limit`, over the vertices not yet contracted.
  const witness = (a: number, skip: number, limit: number, targets: Set<number>) => {
    const dist = new Map<number, number>([[a, 0]]);
    const heap = new Heap();
    heap.push([0, a]);
    let settled = 0;
    let left = targets.size;
    const done = new Set<number>();
    while (heap.size && left > 0 && settled < WITNESS_SETTLED) {
      const [d, v] = heap.pop();
      if (done.has(v) || d > dist.get(v)!) continue;
      if (d > limit) break;
      done.add(v);
      settled++;
      if (targets.has(v)) left--;
      for (const id of out[v]!) {
        const w = to[id]!;
        if (w === skip || contracted[w]) continue;
        const nd = d + cost[id]!;
        if (nd < (dist.get(w) ?? Infinity)) {
          dist.set(w, nd);
          heap.push([nd, w]);
        }
      }
    }
    return dist;
  };

  // The shortcuts contracting `v` needs: for each pair of neighbours, the
  // cheapest way through `v`, where no other way is as cheap.
  const needed = (v: number) => {
    const ins = new Map<number, number>(); // neighbour → cheapest edge into v
    for (const id of into[v]!) {
      const a = from[id]!;
      if (contracted[a] || a === v) continue;
      if (!ins.has(a) || cost[id]! < cost[ins.get(a)!]!) ins.set(a, id);
    }
    const outs = new Map<number, number>();
    for (const id of out[v]!) {
      const b = to[id]!;
      if (contracted[b] || b === v) continue;
      if (!outs.has(b) || cost[id]! < cost[outs.get(b)!]!) outs.set(b, id);
    }
    const shortcuts: [number, number][] = [];
    for (const [a, e1] of ins) {
      const targets = new Set([...outs.keys()].filter((b) => b !== a));
      if (!targets.size) continue;
      let most = 0;
      for (const b of targets) most = Math.max(most, cost[e1]! + cost[outs.get(b)!]!);
      const dist = witness(a, v, most, targets);
      for (const b of targets) {
        const e2 = outs.get(b)!;
        if ((dist.get(b) ?? Infinity) > cost[e1]! + cost[e2]!) shortcuts.push([e1, e2]);
      }
    }
    return { shortcuts, edges: ins.size + outs.size };
  };
  const gone = new Uint32Array(n); // neighbours contracted, to spread contraction out
  const priority = (v: number) => {
    const { shortcuts, edges } = needed(v);
    return shortcuts.length - edges + gone[v]!;
  };

  const coreSize = Math.min(options.core ?? 2000, n);
  const heap = new Heap();
  for (let v = 0; v < n; v++) heap.push([priority(v), v]);
  let order = 0;
  while (n - order > coreSize) {
    const [, v] = heap.pop();
    if (contracted[v]) continue;
    // Lazily: a priority grown since it was pushed goes back.
    const p = priority(v);
    const next = heap.peek();
    if (next && p > next[0]) {
      heap.push([p, v]);
      continue;
    }
    for (const [e1, e2] of needed(v).shortcuts) add(from[e1]!, to[e2]!, cost[e1]! + cost[e2]!, e1, e2, v, -1, -1);
    contracted[v] = 1;
    rank[v] = order++;
    for (const id of [...out[v]!, ...into[v]!]) {
      const w = from[id] === v ? to[id]! : from[id]!;
      if (!contracted[w]) gone[w]!++;
    }
  }
  const core = new Uint8Array(n);
  for (let v = 0; v < n; v++) if (!contracted[v]) core[v] = 1;

  // Documents: a cell for each geohash of the vertices outside the core,
  // and the core, last of them.
  const termOf = (v: number) => (core[v] ? "top" : `c${geohash(at(vertices[v]!)[1], at(vertices[v]!)[0], precision)}`);
  const cellTerms = [...new Set(vertices.map((_, v) => termOf(v)))].sort();
  if (cellTerms[cellTerms.length - 1] !== "top") cellTerms.push("top");
  const docOfTerm = new Map(cellTerms.map((t, d) => [t, d]));
  const members: number[][] = cellTerms.map(() => []);
  for (let v = 0; v < n; v++) members[docOfTerm.get(termOf(v))!]!.push(v);
  const docOf = (v: number) => docOfTerm.get(termOf(v))!;
  const placeOf = new Int32Array(n);
  for (const vs of members) vs.forEach((v, i) => (placeOf[v] = i));

  // Each edge, kept with its owner (PROFILES.md, graph-ch).
  const owned: number[][] = Array.from({ length: n }, () => []);
  const kind = new Uint8Array(from.length);
  for (let id = 0; id < from.length; id++) {
    const a = from[id]!;
    const b = to[id]!;
    if (core[a] && core[b]) kind[id] = 2;
    else kind[id] = rank[b]! > rank[a]! ? 0 : 1;
    owned[kind[id] === 1 ? b : a]!.push(id);
  }

  // Unpack documents, each cell's owners in turn, cut after UNPACK_RECORDS.
  const unpackStart = cellTerms.length;
  const unpackOf = new Int32Array(n).fill(-1);
  const groups: number[][] = [];
  const firstUnpack: number[] = [];
  for (const vs of members) {
    firstUnpack.push(unpackStart + groups.length);
    let group: number[] = [];
    let count = 0;
    for (const v of vs) {
      if (!owned[v]!.length) continue;
      group.push(v);
      unpackOf[v] = unpackStart + groups.length;
      count += owned[v]!.length;
      if (count >= UNPACK_RECORDS) {
        groups.push(group);
        group = [];
        count = 0;
      }
    }
    if (group.length) groups.push(group);
  }

  const builder = new MokujiBuilder({ docsPerPayloadBlock: 1 });
  members.forEach((vs, d) => {
    const w = firstUnpack[d]!;
    const k: number[] = [];
    const p: number[] = [];
    const e: number[] = [];
    const u: number[] = [];
    vs.forEach((v, i) => {
      const point = vertices[v]!;
      k.push(name(v));
      const [lon, lat] = at(point);
      p.push(Math.round(lon * 1e6), Math.round(lat * 1e6), unpackOf[v]! < 0 ? 0 : unpackOf[v]! - w);
      for (const id of owned[v]!) {
        const other = kind[id] === 1 ? from[id]! : to[id]!;
        e.push(i, kind[id]!, name(other), cost[id]!, id, docOf(other));
      }
      const first = upper(point)[0]!;
      for (const l of [...levelsOf[point]!].sort((a, b) => a - b)) if (l !== first) u.push(i, key(l, point));
    });
    const id = builder.addDocument(JSON.stringify({ k, p, w, e, u }));
    if (id !== d) throw new Error(`document ${id} written as ${d}`);
    builder.addPosting(cellTerms[d]!, d);
  });
  for (const group of groups) {
    const s: number[] = [];
    const o: number[] = [];
    for (const v of group) {
      for (const id of owned[v]!) {
        if (child1[id]! >= 0) s.push(id, child1[id]!, child2[id]!, unpackOf[middle[id]!]!);
        else {
          const edge = input.edges[original[id]!]!;
          const [lon, lat] = at(edge.to);
          // The edge's extra numbers after the profile's, as the network has them.
          o.push(id, level[id]!, key(level[id]!, edge.from), key(level[id]!, edge.to), Math.round(lon * 1e6), Math.round(lat * 1e6), edge.cost, ...(edge.extra ?? []));
        }
      }
    }
    builder.addDocument(JSON.stringify({ s, o }));
  }

  const metadata = options.metadata ?? {};
  return builder.finish(
    encodeMetadata({
      ...metadata,
      sources: [
        { contentHash: `sha2-256:${await sha256(network)}`, bound: { digest: networkIndex.digest!, length: network.length } },
        ...(metadata.sources ?? []),
      ],
      generatorParams: { ...writeParams({ docsPerPayloadBlock: 1 }), ...(metadata.generatorParams ?? {}) },
      tokenizerId: "identity",
      profile: {
        id: HIERARCHY_PROFILE,
        params: { levels, precision, "unpack-start": unpackStart, "vertex-width": 3, "edge-width": 6, "original-width": 7 + (input.edges[0]?.extra?.length ?? 0), ...(options.weigh ? { costs: "weighed" } : {}) },
      },
    }),
  );
}
