// A search through a graph-ch file (PROFILES.md): the network's upper levels
// searched through their contraction hierarchy, the levels below them read
// from the network's own file near the ends.

import { MokujiIndex } from "../mokuji.js";
import type { OpenOptions } from "../mokuji.js";
import { geohash } from "../query.js";
import { Lists, StateHeap, States, TermDocs, numbersOf } from "./states.js";
import { prefetches } from "./graph.js";
import { CellVertex, SearchStep } from "./graph.js";
import type { Route, RouteEdge, RouteOptions, RoutingGraph, Step, Vertex } from "./graph.js";
import { RoutingError, hierarchyParamsOf, metres, metresBetween, within } from "./profile.js";
import type { HierarchyParams, LonLat } from "./profile.js";
import { searchRules } from "./transitions.js";

/** One cell of the hierarchy, or its core, as read. @internal */
export interface HierarchyCell {
  /** Its vertices' names. */
  k: Float64Array;
  /** A name → its place in `k`. */
  local: Map<number, number>;
  p: Float64Array;
  w: number;
  e: Float64Array;
  /** A place → the offsets in `e` of the edges up from it, or across the core. */
  out: Lists;
  /** A place → the offsets in `e` of the edges down into it. */
  into: Lists;
  /** A place → the vertex's keys at the network's other levels. */
  up: Lists;
  /** The payload's keys but `k`, `p`, `w`, `e` and `u`: the profile's `t` and `q` where it has them, and the application's. */
  payload: Readonly<Record<string, unknown>>;
}

/** What an unpack document says its owners' edges stand for. */
interface Unpack {
  /** A shortcut's id → the ids of the two edges it joins, and their unpack document. */
  s: Map<number, [number, number, number]>;
  /** An original edge's id → the edge (Original). */
  o: Map<number, Original>;
}

/** An original edge, unpacked: its network level, its ends' keys there, its
 * end's point, its cost as the network has it, and the application's numbers. */
type Original = { level: number; from: number; to: number; point: LonLat; cost: number; index: number; extra: number[] };

/** An edge of the hierarchy a search took, and where to unpack it. */
interface Taken {
  id: number;
  unpack: number;
}

const isInts = (value: unknown): value is number[] => Array.isArray(value) && value.every((x) => Number.isSafeInteger(x));

function parseCell(index: MokujiIndex, params: HierarchyParams, doc: number, text: string): HierarchyCell {
  const { vertexWidth: vw, edgeWidth: ew, unpackStart } = params;
  const refuse = (what: string): never => {
    throw new RoutingError(`cell ${doc}'s payload is not graph-ch: ${what}`);
  };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    refuse("not JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) refuse("not an object");
  const { k, p, w, e, u, ...payload } = value as Record<string, unknown>;
  // Names are keys the search's maps hold, which are never negative.
  if (!isInts(k) || k.some((name) => name < 0)) refuse("k");
  const count = (k as number[]).length;
  if (!isInts(p) || p.length !== count * vw) refuse("p");
  if (!Number.isSafeInteger(w) || (w as number) < unpackStart || (w as number) > index.numDocs) refuse("w");

  if (!isInts(e) || e.length % ew) refuse("e");
  if (!isInts(u) || u.length % 2) refuse("u");
  const edges = e as number[];
  for (let j = 0; j < edges.length; j += ew) {
    const [at, kind, , cost, id, other] = edges.slice(j, j + 6) as [number, number, number, number, number, number];
    const [, , name] = edges.slice(j, j + 3) as [number, number, number];
    if (at < 0 || at >= count || kind < 0 || kind > 2 || name < 0 || cost < 0 || id < 0 || other < 0 || other >= unpackStart) refuse("e");
    // The unpack document of a vertex that owns edges is one of the file's
    // (one that owns none may name any, as the writer's 0 past the last).
    const unpack = (w as number) + (p as number[])[at * vw + 2]!;
    if (unpack < unpackStart || unpack >= index.numDocs) refuse("p");
  }
  const ups = u as number[];
  for (let j = 0; j < ups.length; j += 2) if (ups[j]! < 0 || ups[j]! >= count) refuse("u");
  const offsets = (into: boolean) => {
    const js: number[] = [];
    for (let j = 0; j < edges.length; j += ew) if ((edges[j + 1] === 1) === into) js.push(j);
    return Lists.of(count, js.length, (i) => edges[js[i]!]!, (i) => js[i]!);
  };
  // In typed arrays, and the payload without the profile's keys, as the
  // network's cells are.
  return {
    k: Float64Array.from(k as number[]),
    local: new Map((k as number[]).map((name, i) => [name, i])),
    p: Float64Array.from(p as number[]),
    w: w as number,
    e: Float64Array.from(edges),
    out: offsets(false),
    into: offsets(true),
    up: Lists.of(count, ups.length / 2, (j) => ups[j * 2]!, (j) => ups[j * 2 + 1]!),
    payload,
  };
}

/** A hierarchy's core, read (RoutingHierarchy.readCore): the same for every
 * search over its file, and changed by none, so that searches one after
 * another may share it rather than each read it again. */
export interface HierarchyCore {
  readonly index: MokujiIndex;
  /** @internal */
  readonly cell: HierarchyCell;
}

/** Contraction hierarchies over a network's upper levels, in a graph-ch file
 * bound to the network's, and what of it has been read. */
export class RoutingHierarchy {
  readonly index: MokujiIndex;
  readonly params: HierarchyParams;
  readonly graph: RoutingGraph;
  /** The cells read so far, by document. @internal */
  readonly cells = new Map<number, HierarchyCell>();
  /** The cells' documents by term, as looked up. */
  private readonly termDocs: TermDocs;
  private readonly unpacks = new Map<number, Unpack>();
  /** Rounds of payload reads of this file so far. */
  rounds = 0;

  /** Opens a graph-ch file over `graph`'s network. The dictionary is held. */
  static async open(source: Parameters<typeof MokujiIndex.open>[0], graph: RoutingGraph, options: OpenOptions = {}): Promise<RoutingHierarchy> {
    return new RoutingHierarchy(await MokujiIndex.open(source, { residentDictionary: true, ...options }), graph);
  }

  /** A hierarchy over a file already open; a RoutingError if it does not
   * follow graph-ch, its parameters are not usable, or it is not bound to
   * `graph`'s file, so that its keys may be another network's. `core`, read
   * from this file by readCore, is not read again. */
  constructor(index: MokujiIndex, graph: RoutingGraph, core?: HierarchyCore) {
    this.params = hierarchyParamsOf(index);
    if (!index.boundTo(graph.index)) throw new RoutingError("the hierarchy is not bound to this network's file");
    if (this.params.levels > graph.params.precisions.length) throw new RoutingError("the hierarchy is over more levels than the network has");
    // Not yet: the hierarchy finds the network's cells by its levels'
    // precisions alone, and its writer lays no coarse cells out.
    if (graph.params.coarsePrecisions.some((c, level) => c !== graph.params.precisions[level])) {
      throw new RoutingError("a hierarchy over a network with coarse cells is not supported");
    }
    if (this.params.unpackStart > index.numDocs) throw new RoutingError("the hierarchy's unpack-start is past its last document");
    this.index = index;
    this.termDocs = new TermDocs(index);
    this.graph = graph;
    if (core) {
      if (core.index !== index) throw new RoutingError("a core read from another file");
      this.cells.set(this.core, core.cell);
    }
  }

  /** Reads a graph-ch file's core, in a round of its own, for hierarchies
   * over the file to share (the constructor's `core`). */
  static async readCore(index: MokujiIndex): Promise<HierarchyCore> {
    const params = hierarchyParamsOf(index);
    const doc = params.unpackStart - 1;
    const [text] = await index.payloadSpan([doc]);
    return { index, cell: parseCell(index, params, doc, text!) };
  }

  /** The core's document. */
  get core(): number {
    return this.params.unpackStart - 1;
  }

  /** Reads the cells not yet read among `docs`, in one round. */
  async load(docs: number[]): Promise<void> {
    const want = [...new Set(docs.filter((d) => !this.cells.has(d)))];
    if (!want.length) return;
    for (const d of want) if (d < 0 || d >= this.params.unpackStart) throw new RoutingError(`document ${d} is not a cell of the hierarchy`);
    this.rounds++;
    const texts = await this.index.payloadSpan(want);
    want.forEach((d, i) => this.cells.set(d, parseCell(this.index, this.params, d, texts[i]!)));
  }


  /** Reads the unpack documents not yet read among `docs`, in one round. */
  private async loadUnpack(docs: number[]): Promise<void> {
    const want = [...new Set(docs.filter((d) => !this.unpacks.has(d)))];
    if (!want.length) return;
    for (const d of want) {
      if (d < this.params.unpackStart || d >= this.index.numDocs) throw new RoutingError(`document ${d} is not an unpack document`);
    }
    this.rounds++;
    const texts = await this.index.payloadSpan(want);
    const ow = this.params.originalWidth;
    const places = this.params.places;
    const gw = this.graph.params.edgeWidth;
    want.forEach((d, i) => {
      const refuse = (what: string): never => {
        throw new RoutingError(`unpack document ${d} is not graph-ch: ${what}`);
      };
      let value: unknown;
      try {
        value = JSON.parse(texts[i]!);
      } catch {
        refuse("not JSON");
      }
      if (value === null || typeof value !== "object" || Array.isArray(value)) refuse("not an object");
      const { s, o } = value as Record<string, unknown>;
      if (!isInts(s) || s.length % 4) refuse("s");
      if (!isInts(o) || o.length % ow) refuse("o");
      const shortcuts = new Map<number, [number, number, number]>();
      for (let j = 0; j < (s as number[]).length; j += 4) {
        const [id, c1, c2, at] = (s as number[]).slice(j, j + 4) as [number, number, number, number];
        // Children before their shortcut, so that unpacking ends.
        if (c1 < 0 || c2 < 0 || c1 >= id || c2 >= id) refuse("s");
        shortcuts.set(id, [c1, c2, at]);
      }
      const originals = new Map<number, Original>();
      for (let j = 0; j < (o as number[]).length; j += ow) {
        const [id, level, from, to, lon, lat, cost] = (o as number[]).slice(j, j + 7) as [number, number, number, number, number, number, number];
        if (cost! < 0) refuse("o");
        // With places, its place among its start cell's edges, as an offset
        // in that cell's e, as a route over the network names it.
        const place = places ? (o as number[])[j + ow - 1]! : -1;
        if (places && place < 0) refuse("o");
        const index = places ? place * gw : -1;
        originals.set(id, { level, from, to, point: [lon / 1e6, lat / 1e6], cost, index, extra: (o as number[]).slice(j + 7, j + ow - (places ? 1 : 0)) });
      }
      this.unpacks.set(d, { s: shortcuts, o: originals });
    });
  }

  /** The vertex nearest a point among those in the cells `terms`, by its
   * name: in their documents (read), and in the core. */
  private nearest(p: LonLat, terms: string[], docs: number[], to?: (vertex: Vertex) => boolean): { key: number; m: number; doc: number } | null {
    const vw = this.params.vertexWidth;
    const cells = new Set(terms);
    let best: { key: number; m: number; doc: number } | null = null;
    const consider = (doc: number, inside: (q: LonLat) => boolean) => {
      const cell = this.cells.get(doc)!;
      cell.k.forEach((name, i) => {
        const q: LonLat = [cell.p[i * vw]! / 1e6, cell.p[i * vw + 1]! / 1e6];
        const m = metres(p, q);
        if ((!best || m < best.m) && inside(q) && (!to || to(this.vertexIn(cell, i, q)))) best = { key: name, m, doc };
      });
    };
    for (const d of docs) consider(d, () => true);
    consider(this.core, (q) => cells.has(`c${geohash(q[1], q[0], this.params.precision)}`));
    return best;
  }

  /** The vertex at place `i` of a cell read, at point `q`. */
  private vertexIn(cell: HierarchyCell, i: number, q: LonLat): Vertex {
    const vw = this.params.vertexWidth;
    const key = cell.k[i]!;
    return new CellVertex("hierarchy", key, this.graph.levelOf(Math.floor(key / this.graph.unit)), i, cell.payload, cell.p, vw, cell.up, q);
  }

  /** The point of the vertex named `name`, in one of the cells `docs` (read). */
  private pointIn(name: number, docs: Iterable<number>): LonLat {
    const vw = this.params.vertexWidth;
    for (const d of docs) {
      const cell = this.cells.get(d);
      const i = cell?.local.get(name);
      if (cell && i !== undefined) return [cell.p[i * vw]! / 1e6, cell.p[i * vw + 1]! / 1e6];
    }
    throw new RoutingError(`vertex ${name} is not in the cells read`);
  }

  /** The terms of the hierarchy's cells within `r` metres of a point, read
   * or not: with `r` 0, the cell holding it and the eight around. */
  private termsAround([lon, lat]: LonLat, r: number): string[] {
    const bits = 5 * this.params.precision;
    const dLon = 360 / 2 ** Math.ceil(bits / 2);
    const dLat = 180 / 2 ** Math.floor(bits / 2);
    const rLat = r / 111_000;
    const rLon = r / (111_000 * Math.max(Math.cos((lat * Math.PI) / 180), 0.01));
    // Every cell the box overlaps, a cell wider each way, by the cells' own
    // grid (each named by its centre): a point near another covers the same
    // cells but where the box crosses into the next.
    const terms = new Set<string>();
    const [y0, y1] = [Math.floor((Math.max(-90, lat - rLat - dLat) + 90) / dLat), Math.floor((Math.min(90, lat + rLat + dLat) + 90) / dLat)];
    const [x0, x1] = [Math.floor((lon - rLon - dLon + 180) / dLon), Math.floor((lon + rLon + dLon + 180) / dLon)];
    for (let iy = y0; iy <= y1; iy++) {
      const y = Math.min(90, -90 + (iy + 0.5) * dLat);
      for (let ix = x0; ix <= x1; ix++) {
        const wrapped = ((((-180 + (ix + 0.5) * dLon + 180) % 360) + 360) % 360) - 180;
        terms.add(`c${geohash(y, wrapped, this.params.precision)}`);
      }
    }
    return [...terms];
  }

  /** The documents of the hierarchy's cells within `r` metres of a point,
   * and a cell further: those a search through it reads about an end, for
   * an application that reads them ahead. */
  async cellsNear(point: LonLat, r: number): Promise<number[]> {
    if (!Number.isFinite(r) || r < 0) throw new Error(`cellsNear takes a distance of 0 metres or more: ${r}`);
    return this.termDocs.of(this.termsAround(point, r));
  }

  /** The document of the vertex named `name`, whose point is `point`: its
   * cell, or the core. */
  private async docOf(name: number, point: LonLat): Promise<number> {
    const [doc] = await this.termDocs.of([`c${geohash(point[1], point[0], this.params.precision)}`]);
    if (doc !== undefined) {
      await this.load([doc]);
      if (this.cells.get(doc)!.local.has(name)) return doc;
    }
    await this.load([this.core]);
    if (this.cells.get(this.core)!.local.has(name)) return this.core;
    throw new RoutingError(`vertex ${name} is not in the hierarchy`);
  }

  /** The cheapest route between two points, as `RoutingGraph.route` finds it,
   * with the network's upper levels searched through the hierarchy. The
   * levels below them are followed only near the ends, so `radius` has to
   * give each of them a finite one. Over every level, the network's file is
   * not read, unless `snapLevels` asks it to snap the ends. */
  async route(from: LonLat, to: LonLat, options: RouteOptions = {}): Promise<Route> {
    const graph = this.graph;
    const { radius = [], maxCells = Infinity, prefetch = true } = options;
    if (options.within !== undefined) throw new RangeError("within is for a search of the network, not through a hierarchy");
    const L = this.params.levels;
    const levels = graph.params.precisions.length;
    // The hierarchy follows its levels everywhere, as a search does with no
    // radius for them: one that gives them a radius would find another route.
    for (let level = 1; level < L; level++) {
      if (Number.isFinite(radius[level] ?? Infinity)) {
        throw new RangeError(`the hierarchy is over levels 0 to ${L - 1}, which a search through it follows everywhere: radius[${level}] has to be Infinity`);
      }
    }
    // Over weights, the levels below are the network's own costs but as the
    // application's rules weigh them alike: without rules, a route through
    // both would be the cheapest of neither.
    if (this.params.costs === "weighed" && L < levels && !options.rules) {
      throw new RoutingError("the hierarchy is over weighed costs: a search through it, with levels below it, needs the rules that weigh them alike");
    }
    let reach = 0;
    for (let level = L; level < levels; level++) reach = Math.max(reach, radius[level] ?? Infinity);
    if (!Number.isFinite(reach)) {
      throw new RangeError(`a search through a hierarchy over ${L} level(s) needs a finite radius for levels ${L} to ${levels - 1}`);
    }
    const tally = () => ({ cellsRead: graph.cells.size + this.cells.size, rounds: graph.rounds + this.rounds });
    // Over every level, the hierarchy's cells hold every vertex and its point:
    // the ends snap there, in the round that reads the core, and the network
    // is not read at all. Snapping to some levels only takes the network's.
    // The candidates are the vertices in the 3 × 3 cells of the hierarchy's
    // precision around each end, which are the network's own only where its
    // levels' precisions are the same: elsewhere an end may snap to another
    // vertex than RoutingGraph.snap's. An end with none there snaps in the
    // network instead, so that a sparse place is not left without a route.
    let alone = L === levels && options.snapLevels === undefined;
    type Snap = { key: number; m: number; doc?: number };
    let snapped: [Snap, Snap] | null = null;
    if (alone) {
      graph.check(from, to, options);
      const [aroundFrom, aroundTo] = await Promise.all([this.cellsNear(from, 0), this.cellsNear(to, 0)]);
      await this.load([this.core, ...aroundFrom, ...aroundTo]);
      const sa = this.nearest(from, this.termsAround(from, 0), aroundFrom, options.snapTo);
      const sb = this.nearest(to, this.termsAround(to, 0), aroundTo, options.snapTo);
      snapped = sa && sb ? [sa, sb] : null;
      if (!snapped) alone = false;
    }
    if (!alone) snapped = await graph.snap(from, to, options);
    const known = new Map<number, number>(); // a snapped end's name → its document
    for (const s of snapped ?? []) if (alone && s.doc !== undefined) known.set(s.key, s.doc);
    if (!snapped) return { found: false, reason: "no vertex near an end", ...tally() };
    const [a, b] = snapped;

    const unit = graph.unit;
    const levelOfKey = (key: number) => graph.levelOf(Math.floor(key / unit));
    // A state is a key of the network below the upper levels, or a vertex of
    // the hierarchy by its name, itself a key at an upper level.
    const upper = (key: number) => levelOfKey(key) < L;
    const baseCell = (key: number) => graph.cells.get(Math.floor(key / unit))!;
    // Snapped in the hierarchy, an end is a vertex's name, every key of which
    // is at an upper level.
    const keysOf = (key: number) => (alone ? [key] : [key, ...(baseCell(key).up.get(key % unit) ?? [])]);
    // A vertex's name: its key at the first upper level it is at.
    const nameOf = (keys: number[]) => {
      const uppers = keys.filter(upper).sort((x, y) => levelOfKey(x) - levelOfKey(y));
      return uppers.length ? uppers[0]! : null;
    };
    const where = new Map<number, number>(); // a name → its document
    const place = (name: number) => this.cells.get(where.get(name)!)!.local.get(name)!;
    const hPoint = (name: number): LonLat => {
      const cell = this.cells.get(where.get(name)!)!;
      const i = cell.local.get(name)! * this.params.vertexWidth;
      return [cell.p[i]! / 1e6, cell.p[i + 1]! / 1e6];
    };
    const unpackOf = (name: number) => {
      const cell = this.cells.get(where.get(name)!)!;
      return cell.w + cell.p[cell.local.get(name)! * this.params.vertexWidth + 2]!;
    };
    const enter = async (name: number, point: LonLat) => {
      if (!where.has(name)) where.set(name, known.get(name) ?? (await this.docOf(name, point)));
      return name;
    };
    const endPoint = (key: number) => (alone ? this.pointIn(key, [this.core, ...this.cells.keys()]) : graph.point(key));
    const stateOf = async (key: number) => {
      const name = nameOf(keysOf(key));
      return upper(key) && name !== null ? enter(name, endPoint(key)) : key;
    };
    const pointOf = (state: number) => (upper(state) ? hPoint(state) : graph.point(state));

    // From the points asked for and the vertices they were snapped to, as
    // the network's search measures.
    const [endA, endB] = [endPoint(a.key), endPoint(b.key)];
    const ends: LonLat[] = [from, endA, to, endB];
    const near = (p: LonLat, level: number) => {
      const r = level === 0 ? Infinity : (radius[level] ?? Infinity);
      return r === Infinity || ends.some((q) => within(p, q, r));
    };

    // The vertices a search may come down into: those within reach of an end,
    // where it may leave the upper levels, and those it reaches them from going
    // down, found by climbing from them. The cells covering the ends come in
    // one round with the core, and hold the ends' own vertices.
    // With no levels below the hierarchy, the ends' own names are the seeds.
    const covered = alone ? [] : [...new Set((await Promise.all(ends.map((q) => this.cellsNear(q, reach)))).flat())];
    await this.load([this.core, ...covered]);
    const start = await stateOf(a.key);
    const goalKeys = keysOf(b.key);
    const goalName = nameOf(goalKeys);
    const goals = new Set(goalKeys.filter((k) => !upper(k)));
    if (goalName !== null) goals.add(await enter(goalName, endB));
    const seeds = new Set<number>();
    for (const doc of [this.core, ...covered]) {
      const cell = this.cells.get(doc)!;
      cell.k.forEach((name, i) => {
        const p: LonLat = [cell.p[i * this.params.vertexWidth]! / 1e6, cell.p[i * this.params.vertexWidth + 1]! / 1e6];
        if (ends.some((q) => metres(p, q) <= reach)) {
          seeds.add(name);
          where.set(name, doc);
        }
      });
    }
    if (upper(start)) seeds.add(start);
    if (goalName !== null) seeds.add(goalName);
    const down = new Map<number, { next: number; cost: number; taken: Taken; e: Float64Array; cell: Readonly<Record<string, unknown>>; index: number }[]>();
    let frontier = [...seeds];
    const climbed = new Set(frontier);
    while (frontier.length) {
      const next: number[] = [];
      for (const y of frontier) {
        const cell = this.cells.get(where.get(y)!)!;
        if (!cell.local.has(y)) throw new RoutingError(`vertex ${y} is not in its cell`);
        for (const j of cell.into.get(place(y))) {
          const x = cell.e[j + 2]!;
          // Kept with y, its owner: a rule reads its numbers in y's cell.
          const edge = { next: y, cost: cell.e[j + 3]!, taken: { id: cell.e[j + 4]!, unpack: unpackOf(y) }, e: cell.e, cell: cell.payload, index: j };
          (down.get(x) ?? down.set(x, []).get(x)!).push(edge);
          if (!climbed.has(x)) {
            climbed.add(x);
            where.set(x, cell.e[j + 5]!);
            next.push(x);
          }
        }
      }
      await this.load(next.map((x) => where.get(x)!));
      frontier = next;
    }

    // Forward, from the start: below the upper levels as RoutingGraph.route
    // goes; through them up, across the core, and down where the climb found.
    const before = tally().cellsRead;
    const perMetre = (graph.params.costPerKm ?? 0) / 1000;
    const bound = (p: LonLat) => metres(p, endB) * perMetre;
    // The bound from a key or name, in a cell read, without its point as an array.
    const vwH = this.params.vertexWidth;
    const vwG = graph.params.vertexWidth;
    const boundOf = (state: number) => {
      let lon: number, lat: number;
      if (upper(state)) {
        const c = this.cells.get(where.get(state)!)!;
        const i = c.local.get(state)! * vwH;
        lon = c.p[i]! / 1e6;
        lat = c.p[i + 1]! / 1e6;
      } else {
        const c = graph.cells.get(Math.floor(state / unit))!;
        const i = (state % unit) * vwG;
        lon = c.n[i]! / 1e6;
        lat = c.n[i + 1]! / 1e6;
      }
      return metresBetween(lon, lat, endB[0], endB[1]) * perMetre;
    };
    // A move: where to, its cost and kind, and its edge's numbers as where
    // they are (`e`, from `index`, of `width`; none for a change of level),
    // sliced only for a rule; for a hierarchy's edge, what unpacks it, and the
    // document of the vertex it goes to; for the network's, its cell's document.
    // Kept in a pool and filled in for each state expanded, every field set
    // (-1 or null for none), so that a long search makes none per step.
    type Move = {
      next: number;
      cost: number;
      kind: Step["kind"];
      e: Float64Array | null;
      index: number;
      width: number;
      cell: Readonly<Record<string, unknown>> | null;
      takenId: number;
      takenUnpack: number;
      doc: number;
      baseDoc: number;
      ns: number;
    };
    const pool: Move[] = [];
    let count = 0;
    const move = (next: number, cost: number, kind: Step["kind"], e: Float64Array | null, index: number, width: number, cell: Readonly<Record<string, unknown>> | null, takenId: number, takenUnpack: number, doc: number, baseDoc: number) => {
      let m = pool[count];
      if (!m) pool.push((m = { next, cost, kind, e, index, width, cell, takenId, takenUnpack, doc, baseDoc, ns: -1 }));
      else {
        m.next = next;
        m.cost = cost;
        m.kind = kind;
        m.e = e;
        m.index = index;
        m.width = width;
        m.cell = cell;
        m.takenId = takenId;
        m.takenUnpack = takenUnpack;
        m.doc = doc;
        m.baseDoc = baseDoc;
        m.ns = -1;
      }
      count++;
    };
    // A state is a key or a name, or with rules that and the application's
    // state, by an id: the key or name itself without rules.
    const rules = searchRules({ network: graph.params, hierarchy: this.params, keysOf: (k) => graph.keysOf(k) }, options.transitions, options.rules);
    // The step a rule is asked about, changed for each (Step).
    const step = new SearchStep();
    // States as the network's search keeps them (states.ts): a key or name,
    // and with rules the application's state.
    const states = new States(!!rules);
    const vertexOf = (key: number): Vertex => {
      if (!upper(key)) return graph.vertex(key);
      const cell = this.cells.get(where.get(key)!)!;
      const i = place(key);
      return new CellVertex("hierarchy", key, levelOfKey(key), i, cell.payload, cell.p, this.params.vertexWidth, cell.up);
    };
    const startState = rules?.start(vertexOf(start));
    const first = states.make(start, startState, rules ? rules.id(startState) : undefined);
    states.best[first] = 0;
    const heap = new StateHeap();
    heap.push(bound(pointOf(start)), 0, first);
    let found = -1;
    let expanded = 0;
    let reason = "not connected";
    const ew = this.params.edgeWidth;
    while (heap.size) {
      const s = heap.pop();
      const g = heap.popped;
      if (g > states.best[s]!) continue;
      const state = states.key[s]!;
      if (goals.has(state)) {
        found = s;
        break;
      }
      expanded++;
      const p = pointOf(state);
      count = 0;
      if (upper(state)) {
        const cell = this.cells.get(where.get(state)!)!;
        const i = place(state);
        for (let x = cell.out.start(i), xe = cell.out.end(i); x < xe; x++) {
          const j = cell.out.at(x);
          move(cell.e[j + 2]!, cell.e[j + 3]!, cell.e[j + 1] === 2 ? "core" : "up", cell.e, j, ew, cell.payload, cell.e[j + 4]!, unpackOf(state), cell.e[j + 5]!, -1);
        }
        for (const m of down.get(state) ?? []) move(m.next, m.cost, "down", m.e, m.index, ew, m.cell, m.taken.id, m.taken.unpack, where.get(m.next)!, -1);
        // Off the upper levels, near an end.
        for (let x = cell.up.start(i), xe = cell.up.end(i); x < xe; x++) {
          const k = cell.up.at(x);
          if (!upper(k) && near(p, levelOfKey(k))) move(k, 0, "level", null, -1, 0, null, -1, -1, -1, -1);
        }
      } else {
        const cell = baseCell(state);
        const i = state % unit;
        const level = cell.level;
        // Onto the upper levels by the vertex's name: its key at the first
        // upper level it is at (nameOf, without the arrays).
        let name = -1;
        let nameLevel = Infinity;
        for (let x = cell.up.start(i), xe = cell.up.end(i); x < xe; x++) {
          const k = cell.up.at(x);
          const l = levelOfKey(k);
          if (upper(k)) {
            if (l < nameLevel) [name, nameLevel] = [k, l];
            continue;
          }
          if (l < level || near(p, l)) move(k, 0, "level", null, -1, 0, null, -1, -1, -1, -1);
        }
        if (name >= 0) move(where.has(name) ? name : await enter(name, p), 0, "level", null, -1, 0, null, -1, -1, -1, -1);
        if (near(p, level)) {
          const gw = graph.params.edgeWidth;
          const baseDoc = Math.floor(state / unit);
          for (let x = cell.out.start(i), xe = cell.out.end(i); x < xe; x++) {
            const j = cell.out.at(x);
            move(cell.e[j + 1]!, cell.e[j + 2]!, "edge", cell.e, j, gw, cell.payload, -1, -1, -1, baseDoc);
          }
        }
      }
      // Each move as a state, past the application's rules.
      let from: Vertex | undefined;
      // A move taken is one given a state (`ns`); the others keep -1.
      let taken = 0;
      for (let x = 0; x < count; x++) {
        const m = pool[x]!;
        let cost = m.cost;
        let ns: number;
        if (rules) {
          from ??= vertexOf(state);
          step.from = from;
          step.to = m.next;
          step.kind = m.kind;
          step.cost = cost;
          step.set(m.e, m.index, m.width);
          step.cell = m.cell ?? from.payload;
          const r = rules.step(states.state(s), step);
          if (!r) continue;
          if (r.cost !== undefined) {
            if (!(r.cost >= cost)) throw new RangeError(`a rule made a step cost ${r.cost}, less than its ${cost}`);
            cost = r.cost;
          }
          const id = rules.id(r.state);
          const known = states.find(m.next, id);
          if (known >= 0 && g + cost >= states.best[known]!) continue;
          ns = known >= 0 ? known : states.add(m.next, r.state, id);
        } else {
          const known = states.find(m.next);
          if (known >= 0 && g + cost >= states.best[known]!) continue;
          ns = known >= 0 ? known : states.add(m.next);
        }
        m.cost = cost;
        m.ns = ns;
        taken++;
      }
      if (!taken) continue;
      const hDocs: number[] = [];
      const baseDocs: number[] = [];
      for (let x = 0; x < count; x++) {
        const m = pool[x]!;
        if (m.ns < 0) continue;
        if (upper(m.next)) {
          if (m.doc >= 0 && !where.has(m.next)) where.set(m.next, m.doc);
          hDocs.push(where.get(m.next)!);
        } else baseDocs.push(Math.floor(m.next / unit));
      }
      // Most steps have nothing to read: they go on without waiting.
      if (hDocs.some((d) => !this.cells.has(d)) || baseDocs.some((d) => !graph.cells.has(d))) {
        await Promise.all([this.load(hDocs), graph.load(baseDocs, !upper(state) && prefetches(prefetch, baseCell(state).level) ? baseCell(state).r : [])]);
      }
      if (tally().cellsRead - before > maxCells) {
        reason = `gave up after ${maxCells} cells`;
        break;
      }
      for (let x = 0; x < count; x++) {
        const m = pool[x]!;
        if (m.ns < 0) continue;
        const ng = g + m.cost;
        if (ng >= states.best[m.ns]!) continue;
        if (upper(m.next) && !this.cells.get(where.get(m.next)!)!.local.has(m.next)) throw new RoutingError(`vertex ${m.next} is not in its cell`);
        if (!upper(m.next)) {
          const nextCell = graph.cells.get(Math.floor(m.next / unit));
          if (!nextCell || (m.next % unit) * graph.params.vertexWidth >= nextCell.n.length) throw new RoutingError(`key ${m.next} names no vertex`);
        }
        states.best[m.ns] = ng;
        states.prev[m.ns] = s;
        states.prevDoc[m.ns] = m.baseDoc;
        states.prevIndex[m.ns] = m.baseDoc >= 0 ? m.index : -1;
        states.takenId[m.ns] = m.takenId;
        states.takenUnpack[m.ns] = m.takenUnpack;
        heap.push(ng + boundOf(m.next), ng, m.ns);
      }
    }
    if (found < 0) return { found: false, reason, snapped: [a.m, b.m], ends: [a.key, b.key], expanded, ...tally() };

    // The path, its hierarchy edges told as the network's, a round a depth.
    const steps: { state: number; taken?: Taken; edge?: RouteEdge }[] = [];
    for (let x = found; x >= 0; x = states.prev[x]!) {
      const key = states.key[x]!;
      const d = states.prevDoc[x]!;
      let edge: RouteEdge | undefined;
      if (d >= 0) {
        const c = graph.cells.get(d)!;
        const j = states.prevIndex[x]!;
        const fromKey = d * unit + c.e[j]!;
        edge = { from: fromKey, to: key, level: c.level, points: [graph.point(fromKey), graph.point(key)], cost: c.e[j + 2]!, index: j, extra: numbersOf(c.e, j + 3, j + graph.params.edgeWidth) };
      }
      const taken = states.takenUnpack[x]! >= 0 ? { id: states.takenId[x]!, unpack: states.takenUnpack[x]! } : undefined;
      steps.push({ state: key, ...(taken ? { taken } : {}), ...(edge ? { edge } : {}) });
    }
    steps.reverse();
    type Piece = { taken: Taken } | Original;
    const pieces: (Piece[] | null)[] = steps.map((s) => (s.taken ? [{ taken: s.taken }] : null));
    for (;;) {
      const open = pieces.flatMap((ps) => (ps ?? []).flatMap((x) => ("taken" in x ? [x.taken.unpack] : [])));
      if (!open.length) break;
      await this.loadUnpack(open);
      for (let i = 0; i < pieces.length; i++) {
        const ps = pieces[i];
        if (!ps) continue;
        pieces[i] = ps.flatMap((x): Piece[] => {
          if (!("taken" in x)) return [x];
          const unpack = this.unpacks.get(x.taken.unpack)!;
          const shortcut = unpack.s.get(x.taken.id);
          if (shortcut) return [{ taken: { id: shortcut[0], unpack: shortcut[2] } }, { taken: { id: shortcut[1], unpack: shortcut[2] } }];
          const original = unpack.o.get(x.taken.id);
          if (!original) throw new RoutingError(`edge ${x.taken.id} is not in its unpack document ${x.taken.unpack}`);
          return [original];
        });
      }
    }
    const keys: number[] = [];
    const line: LonLat[] = [];
    const edges: RouteEdge[] = [];
    const visit = (key: number, point: LonLat) => {
      if (keys[keys.length - 1] !== key) keys.push(key);
      const last = line[line.length - 1];
      if (!last || last[0] !== point[0] || last[1] !== point[1]) line.push(point);
    };
    steps.forEach((step, i) => {
      const ps = pieces[i];
      if (!ps) {
        if (step.edge) edges.push(step.edge);
        visit(step.state, pointOf(step.state));
        return;
      }
      for (const x of ps as Original[]) {
        // Its start is where the route got to: the end of the step before.
        edges.push({ from: x.from, to: x.to, level: x.level, points: [line[line.length - 1]!, x.point], cost: x.cost, index: x.index, extra: x.extra });
        if (keys[keys.length - 1] !== x.from) keys.push(x.from);
        visit(x.to, x.point);
      }
    });
    return { found: true, cost: states.best[found]!, keys, line, edges, snapped: [a.m, b.m], ends: [a.key, b.key], expanded, ...tally() };
  }
}
