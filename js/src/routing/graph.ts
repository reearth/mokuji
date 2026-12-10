// A search over a graph-cells file (PROFILES.md): the ends found by looking
// up the cells around them, every other cell read by document ID as an edge
// reaches it, so that a route reads the part of the network it spreads over.

import { MokujiIndex } from "../mokuji.js";
import type { OpenOptions } from "../mokuji.js";
import { cellsAround } from "../query.js";
import { RoutingError, metres, paramsOf } from "./profile.js";
import type { GraphParams, LonLat } from "./profile.js";

/** One cell, as read. @internal */
export interface Cell {
  level: number;
  /** `n` as written: `vertexWidth` numbers a vertex, longitude and latitude first. */
  n: number[];
  /** `e` as written: `edgeWidth` numbers an edge. */
  e: number[];
  /** A vertex's place → the offsets in `e` of the edges leaving it. */
  out: Map<number, number[]>;
  /** A vertex's place → its keys at the other levels. */
  up: Map<number, number[]>;
  r: number[];
}

/** How a route is searched. */
export interface RouteOptions {
  /** For each level, how far from either end, in metres, the search follows
   * that level's edges; a level past the end of this array, or given
   * `Infinity`, everywhere. Level 0 is followed everywhere whatever this says.
   * With every level everywhere, the route is the cheapest there is; a
   * finite radius trades that for reading fewer cells, as a long drive keeps
   * to main roads between the streets at its ends. */
  radius?: number[];
  /** The levels whose vertices an end may be snapped to: every level unless
   * given. A vertex is at the levels it has edges at, so a crossing of a
   * trunk road and a main road is at neither's level of streets. */
  snapLevels?: number[];
  /** Give up once the search has read this many cells, beyond those around
   * the ends. */
  maxCells?: number;
  /** When a step has cells to read, read with them those around the cell the
   * step is from (`r`), so that the next steps find them read. On unless
   * false. */
  prefetch?: boolean;
}

/** A route, or why there is none. */
export interface Route {
  found: boolean;
  /** Why no route was found. */
  reason?: string;
  /** The route's cost, in the file's `cost` unit. */
  cost?: number;
  /** The keys the route passes, a vertex's keys at two levels both listed
   * where the route changes level there. */
  keys?: number[];
  /** The route's vertices, one point each. */
  line?: LonLat[];
  /** How far each end is, in metres, from the vertex it was snapped to. */
  snapped?: [number, number];
  /** Cells read for this graph so far. */
  cellsRead: number;
  /** Rounds of payload reads for this graph so far. */
  rounds: number;
}

/** A binary heap of [priority, …], least first. @internal */
export class Heap<T extends [number, ...unknown[]]> {
  private items: T[] = [];
  get size(): number {
    return this.items.length;
  }
  push(item: T): void {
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
  pop(): T {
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

const isInts = (value: unknown): value is number[] => Array.isArray(value) && value.every((x) => Number.isSafeInteger(x));

/** A road network in a graph-cells file, and the cells of it read so far. */
export class RoutingGraph {
  readonly index: MokujiIndex;
  readonly params: GraphParams;
  /** Keys a cell: a key is doc × unit + the vertex's place. @internal */
  readonly unit: number;
  /** The cells read so far, by document. @internal */
  readonly cells = new Map<number, Cell>();
  /** Rounds of payload reads so far. */
  rounds = 0;

  /** Opens a graph-cells file. The dictionary is held, so that looking up the
   * cells around an end reads nothing more. */
  static async open(source: Parameters<typeof MokujiIndex.open>[0], options: OpenOptions = {}): Promise<RoutingGraph> {
    return new RoutingGraph(await MokujiIndex.open(source, { residentDictionary: true, ...options }));
  }

  /** A graph over a file already open; a RoutingError if it does not follow
   * graph-cells or its parameters are not usable. */
  constructor(index: MokujiIndex) {
    this.params = paramsOf(index);
    this.index = index;
    this.unit = 2 ** this.params.localBits;
  }

  /** The level a document's cell is at. */
  levelOf(doc: number): number {
    const starts = this.params.levelStarts;
    let level = 0;
    while (level + 1 < starts.length && doc >= starts[level + 1]!) level++;
    return level;
  }

  /** The point of a vertex in a cell already read. */
  point(key: number): LonLat {
    const cell = this.cells.get(Math.floor(key / this.unit))!;
    const i = (key % this.unit) * this.params.vertexWidth;
    return [cell.n[i]! / 1e6, cell.n[i + 1]! / 1e6];
  }

  /** The documents of the cells of a level around a point (3 × 3), those the
   * file has. */
  async cellsAround([lon, lat]: LonLat, level: number): Promise<number[]> {
    const terms = cellsAround(lat, lon, this.params.precisions[level]!).map((g) => `${level}${g}`);
    // A writer may store a cell's postings rather than imply them (SPEC.md
    // §5.3.4), so they are read as postings, in one read where any are stored.
    const found = (await this.index.exactMany(terms)).filter((e) => e !== null);
    found.sort((x, y) => x.postingsOffset - y.postingsOffset);
    const postings = await this.index.postingsSpan(found);
    return [...new Set(postings.flatMap((p) => p.docs))];
  }

  /** Reads the cells not yet read among `docs`, and those among `extra`
   * with them, in one round. */
  async load(docs: number[], extra: number[] = []): Promise<void> {
    const missing = (ds: number[]) => ds.filter((d) => !this.cells.has(d));
    if (!missing(docs).length) return;
    const want = [...new Set([...missing(docs), ...missing(extra)])];
    for (const d of want) if (d >= this.index.numDocs) throw new RoutingError(`document ${d} is past the file's last`);
    this.rounds++;
    const texts = await this.index.payloadSpan(want);
    want.forEach((d, i) => this.cells.set(d, this.parse(d, texts[i]!)));
  }

  private parse(doc: number, text: string): Cell {
    const { vertexWidth, edgeWidth } = this.params;
    const refuse = (what: string): never => {
      throw new RoutingError(`cell ${doc}'s payload is not graph-cells: ${what}`);
    };
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      refuse("not JSON");
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) refuse("not an object");
    const { n, e, u, r } = value as Record<string, unknown>;
    if (!isInts(n) || n.length % vertexWidth) refuse("n");
    if (!isInts(e) || e.length % edgeWidth) refuse("e");
    if (!isInts(u) || u.length % 2) refuse("u");
    if (!isInts(r)) refuse("r");
    const vertices = (n as number[]).length / vertexWidth;
    const level = this.levelOf(doc);
    // A key's document is in the file, and at the level the key has to be at.
    const docOf = (key: number) => {
      const d = Math.floor(key / this.unit);
      return key >= 0 && d < this.index.numDocs ? d : -1;
    };
    const out = new Map<number, number[]>();
    for (let j = 0; j < (e as number[]).length; j += edgeWidth) {
      const from = (e as number[])[j]!;
      const to = docOf((e as number[])[j + 1]!);
      if (from < 0 || from >= vertices || to < 0 || this.levelOf(to) !== level || (e as number[])[j + 2]! < 0) refuse("e");
      (out.get(from) ?? out.set(from, []).get(from)!).push(j);
    }
    const up = new Map<number, number[]>();
    for (let j = 0; j < (u as number[]).length; j += 2) {
      const at = (u as number[])[j]!;
      const other = docOf((u as number[])[j + 1]!);
      if (at < 0 || at >= vertices || other < 0 || this.levelOf(other) === level) refuse("u");
      (up.get(at) ?? up.set(at, []).get(at)!).push((u as number[])[j + 1]!);
    }
    if ((r as number[]).some((d) => d < 0 || d >= this.index.numDocs || this.levelOf(d) !== level)) refuse("r");
    return { level, n: n as number[], e: e as number[], out, up, r: r as number[] };
  }

  /** The vertex of the cells read among `docs` nearest a point, and how far it is. */
  nearest(p: LonLat, docs: number[]): { key: number; m: number } | null {
    const w = this.params.vertexWidth;
    let best: { key: number; m: number } | null = null;
    for (const d of docs) {
      const n = this.cells.get(d)!.n;
      for (let i = 0; i < n.length; i += w) {
        const m = metres(p, [n[i]! / 1e6, n[i + 1]! / 1e6]);
        if (!best || m < best.m) best = { key: d * this.unit + i / w, m };
      }
    }
    return best;
  }

  /** Checks the ends and the options both searches take. @internal */
  check(from: LonLat, to: LonLat, options: RouteOptions): void {
    const levels = this.params.precisions.length;
    const { radius = [], snapLevels = [], maxCells = Infinity } = options;
    for (const level of snapLevels) {
      if (!Number.isInteger(level) || level < 0 || level >= levels) {
        throw new RangeError(`snapLevels has ${level}: the file has levels 0 to ${levels - 1}`);
      }
    }
    for (const p of [from, to]) {
      if (!(Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90)) throw new RangeError(`not a point on the earth: ${p}`);
    }
    if (!radius.every((r) => r >= 0)) throw new RangeError(`radius is metres, none negative: ${radius}`);
    if (!(maxCells >= 0)) throw new RangeError(`maxCells is a count: ${maxCells}`);
  }

  /** Checks the options both searches take, and snaps each end to the
   * nearest vertex of the cells around it; null if there is none. @internal */
  async snap(from: LonLat, to: LonLat, options: RouteOptions): Promise<[{ key: number; m: number }, { key: number; m: number }] | null> {
    this.check(from, to, options);
    const { snapLevels = this.params.precisions.map((_, level) => level) } = options;
    const aroundAll = async (p: LonLat) => [...new Set((await Promise.all(snapLevels.map((level) => this.cellsAround(p, level)))).flat())];
    const [around, aroundTo] = await Promise.all([aroundAll(from), aroundAll(to)]);
    await this.load([...around, ...aroundTo]);
    const a = this.nearest(from, around);
    const b = this.nearest(to, aroundTo);
    return a && b ? [a, b] : null;
  }

  /** The cheapest route between two points, each snapped to the nearest
   * vertex of the cells around it. */
  async route(from: LonLat, to: LonLat, options: RouteOptions = {}): Promise<Route> {
    const { radius = [], maxCells = Infinity, prefetch = true } = options;
    const tally = () => ({ cellsRead: this.cells.size, rounds: this.rounds });
    const snapped = await this.snap(from, to, options);
    if (!snapped) return { found: false, reason: "no vertex near an end", ...tally() };
    const [a, b] = snapped;

    const before = this.cells.size;
    const goal = this.point(b.key);
    const perMetre = (this.params.costPerKm ?? 0) / 1000;
    const bound = (p: LonLat) => metres(p, goal) * perMetre;
    // Measured from the vertices the ends were snapped to, so that an end
    // further than a radius from its road still starts on it.
    const ends = [this.point(a.key), goal];
    const near = (p: LonLat, level: number) => {
      const r = level === 0 ? Infinity : (radius[level] ?? Infinity);
      return r === Infinity || Math.min(metres(p, ends[0]!), metres(p, ends[1]!)) <= r;
    };
    // The goal is reached at any of its keys.
    const goalCell = this.cells.get(Math.floor(b.key / this.unit))!;
    const goalKeys = new Set([b.key, ...(goalCell.up.get(b.key % this.unit) ?? [])]);

    const best = new Map<number, number>([[a.key, 0]]);
    const prev = new Map<number, number>();
    const heap = new Heap<[number, number, number]>();
    heap.push([bound(this.point(a.key)), 0, a.key]);
    let found: number | null = null;
    let reason = "not connected";
    type Move = { next: number; cost: number };
    while (heap.size) {
      const [, g, key] = heap.pop();
      if (g > best.get(key)!) continue;
      if (goalKeys.has(key)) {
        found = key;
        break;
      }
      const cell = this.cells.get(Math.floor(key / this.unit))!;
      const i = key % this.unit;
      const p = this.point(key);
      // Down to a finer level only where that level is followed; the level is
      // the key's document's, known without reading its cell.
      const moves: Move[] = (cell.up.get(i) ?? [])
        .filter((next) => {
          const level = this.levelOf(Math.floor(next / this.unit));
          return level < cell.level || near(p, level);
        })
        .map((next) => ({ next, cost: 0 }));
      if (near(p, cell.level)) {
        for (const j of cell.out.get(i) ?? []) moves.push({ next: cell.e[j + 1]!, cost: cell.e[j + 2]! });
      }
      const better = moves.filter((m) => g + m.cost < (best.get(m.next) ?? Infinity));
      if (!better.length) continue;
      await this.load(
        better.map((m) => Math.floor(m.next / this.unit)),
        prefetch ? cell.r : [],
      );
      if (this.cells.size - before > maxCells) {
        reason = `gave up after ${maxCells} cells`;
        break;
      }
      for (const m of better) {
        const ng = g + m.cost;
        if (ng >= (best.get(m.next) ?? Infinity)) continue;
        const nextCell = this.cells.get(Math.floor(m.next / this.unit));
        if (!nextCell || (m.next % this.unit) * this.params.vertexWidth >= nextCell.n.length) {
          throw new RoutingError(`key ${m.next} names no vertex`);
        }
        const q = this.point(m.next);
        best.set(m.next, ng);
        prev.set(m.next, key);
        heap.push([ng + bound(q), ng, m.next]);
      }
    }
    if (found === null) return { found: false, reason, snapped: [a.m, b.m], ...tally() };
    const keys = [found];
    for (let k = found; prev.has(k); ) {
      k = prev.get(k)!;
      keys.push(k);
    }
    keys.reverse();
    const line: LonLat[] = [];
    for (const k of keys) {
      const pt = this.point(k);
      const last = line[line.length - 1];
      if (!last || last[0] !== pt[0] || last[1] !== pt[1]) line.push(pt);
    }
    return { found: true, cost: best.get(found)!, keys, line, snapped: [a.m, b.m], ...tally() };
  }
}
