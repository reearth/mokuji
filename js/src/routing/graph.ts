// A search over a graph-cells file (PROFILES.md): the ends found by looking
// up the cells around them, every other cell read by document ID as an edge
// reaches it, so that a route reads the part of the network it spreads over.

import { MokujiIndex } from "../mokuji.js";
import type { OpenOptions } from "../mokuji.js";
import { cellsAround, geohash } from "../query.js";
import { RoutingError, metres, metresBetween, paramsOf, within } from "./profile.js";
import type { GraphParams, LonLat } from "./profile.js";
import { Lists, StateHeap, States, TermDocs, numbersOf } from "./states.js";
import { searchRules } from "./transitions.js";
import type { TransitionOptions } from "./transitions.js";

/** One cell, as read. @internal */
export interface Cell {
  level: number;
  /** `n` as written: `vertexWidth` numbers a vertex, longitude and latitude first. */
  n: Float64Array;
  /** `e` as written: `edgeWidth` numbers an edge. */
  e: Float64Array;
  /** A vertex's place → the offsets in `e` of the edges leaving it. */
  out: Lists;
  /** A vertex's place → its keys at the other levels. */
  up: Lists;
  r: number[];
  /** The payload's keys but `n`, `e`, `u` and `r`: the profile's `t` and `q` where it has them, and the application's. */
  payload: Readonly<Record<string, unknown>>;
}

/** A vertex as a search reads it, for the application's rules. */
export interface Vertex {
  /** Which file it was read from: the network's, or a hierarchy's. */
  source: "network" | "hierarchy";
  /** Its key in the network, or its name in a hierarchy. */
  key: number;
  /** Its keys at every level the cell read says it is at, `key` first. */
  keys: number[];
  /** The network level of `key`. */
  level: number;
  point: LonLat;
  /** Its numbers in its cell: in the network, `n`'s; in a hierarchy, `p`'s,
   * whose layout is not `n`'s. The application's come after the profile's. */
  numbers: number[];
  /** `numbers[j]`, without the array: a rule asked at every step reads one
   * or two. */
  number(j: number): number;
  /** Its cell's payload, the application's keys included. Read only. */
  payload: Readonly<Record<string, unknown>>;
  /** Its place in its cell. */
  place: number;
}

/** A Vertex of a cell read, whose arrays (`keys`, `numbers`, `point`) are
 * made when first read: a search makes one for each state it expands with
 * rules, which read few of them. Internal. */
export class CellVertex implements Vertex {
  private keysMade?: number[];
  private numbersMade?: number[];
  private pointMade?: LonLat;
  constructor(
    readonly source: "network" | "hierarchy",
    readonly key: number,
    readonly level: number,
    readonly place: number,
    readonly payload: Readonly<Record<string, unknown>>,
    /** Its cell's `n` (or a hierarchy's `p`), of `width` numbers a vertex. */
    private readonly table: Float64Array,
    private readonly width: number,
    /** Its cell's keys at the other levels, by place. */
    private readonly up: Lists,
    point?: LonLat,
  ) {
    this.pointMade = point;
  }
  get keys(): number[] {
    if (!this.keysMade) {
      const keys = [this.key];
      for (let x = this.up.start(this.place), xe = this.up.end(this.place); x < xe; x++) keys.push(this.up.at(x));
      this.keysMade = keys;
    }
    return this.keysMade;
  }
  get numbers(): number[] {
    return (this.numbersMade ??= numbersOf(this.table, this.place * this.width, (this.place + 1) * this.width));
  }
  get point(): LonLat {
    const i = this.place * this.width;
    return (this.pointMade ??= [this.table[i]! / 1e6, this.table[i + 1]! / 1e6]);
  }
  number(j: number): number {
    // An integer in range only: `j` added to an offset, a string would join.
    return Number.isInteger(j) && j >= 0 && j < this.width ? this.table[this.place * this.width + j]! : (undefined as unknown as number);
  }
}

/** A step a search is about to take. A search asks about each step with one
 * object it changes for the next: a rule may keep what its fields hold
 * (`from`, `numbers`, `cell`), never the object itself. */
export interface Step {
  from: Vertex;
  /** The key, or a hierarchy's name, it goes to. */
  to: number;
  /** An edge of the network; a change of level at one vertex, at no cost;
   * or a hierarchy's edge up, down, or across its core. */
  kind: "edge" | "level" | "up" | "down" | "core";
  cost: number;
  /** The edge's numbers in its cell's `e`, the application's after the
   * profile's; empty for a change of level. */
  numbers: number[];
  /** `numbers[j]`, without the array: a rule asked at every step reads a few. */
  number(j: number): number;
  /** Where the edge's numbers start in its cell's `e`; -1 for a change of level. */
  index: number;
  /** The application's keys in the payload of the cell the edge is in:
   * `from`'s, but for a hierarchy's edge down, which is kept with the vertex
   * it goes to. */
  cell: Readonly<Record<string, unknown>>;
}

/** The Step a search asks its rules about, one a search, changed for each
 * step; its numbers are read from the cell's `e` where they are. Internal. */
export class SearchStep implements Step {
  from = undefined as unknown as Vertex;
  to = 0;
  kind: Step["kind"] = "edge";
  cost = 0;
  index = -1;
  cell: Readonly<Record<string, unknown>> = {};
  private e: Float64Array | null = null;
  private width = 0;
  /** The edge's numbers: `width` of `e` from `index`; none for `e` null. */
  set(e: Float64Array | null, index: number, width: number): void {
    this.e = e;
    this.index = index;
    this.width = width;
  }
  get numbers(): number[] {
    return this.e ? numbersOf(this.e, this.index, this.index + this.width) : [];
  }
  number(j: number): number {
    return this.e !== null && Number.isInteger(j) && j >= 0 && j < this.width ? this.e[this.index + j]! : (undefined as unknown as number);
  }
}

/** Rules an application adds to a search, such as turns a car may not
 * make: a state of its own, carried along the route and asked at each step.
 * S is the application's. */
export interface Rules<S = unknown> {
  /** The state at the vertex the route starts at. */
  start(at: Vertex): S;
  /** Whether a step may be taken from `state`: null if not, else the state
   * after it, and its cost if more than `step.cost` (never less, as a
   * search's bound assumes). */
  step(state: S, step: Step): { state: S; cost?: number } | null;
  /** States with the same id are one: a vertex is searched once in each. */
  id(state: S): string | number;
}

/** An edge of the network a route took. */
export interface RouteEdge {
  /** Its ends' keys, at its level. */
  from: number;
  to: number;
  level: number;
  /** Its ends' points. */
  points: [LonLat, LonLat];
  /** Its cost as the network has it, not as rules or a hierarchy over
   * weights weighed it. */
  cost: number;
  /** Where its numbers start in its cell's `e` (as Step's `index`), for an
   * edge the network was searched by, or one a hierarchy with `places`
   * was unpacked into; -1 for one a hierarchy without was unpacked into. */
  index: number;
  /** Its numbers past the first three, as the network has them: the
   * application's, and with `edge-link` its link among them; in `e` for an
   * edge the network was searched by, in `o` for one a hierarchy's was
   * unpacked into. */
  extra: number[];
}

/** How a route is searched. */
export interface RouteOptions {
  /** For each level, how far from either end (the point asked for, or the
   * vertex it was snapped to), in metres, the search follows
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
   * step is from (`r`), so that the next steps find them read: from a cell of
   * any level, unless false, or of the levels listed (an application that
   * has read the cells near the ends ahead wants them only at level 0). */
  prefetch?: boolean | number[];
  /** The application's rules: see Rules. They are asked after the file's
   * own transitions and `turn-back` (`transitions`), over the cost those
   * gave a step. */
  rules?: Rules<any>;
  /** Whether, and how, to keep to the file's transitions and `turn-back`
   * (PROFILES.md, graph-cells): kept to, at what the file says, unless
   * false; options to leave either out or weigh what a transition adds.
   * A file with neither has nothing to keep to. */
  transitions?: boolean | TransitionOptions;
  /** The only cells the search may enter, by document, such as those
   * `cellsAlong` gives for a corridor: a step to a vertex in any other is
   * not taken, nor are cells outside them read ahead. The cells the ends
   * snap in are to be among them, at the levels they snap at. Not for a
   * search through a hierarchy. */
  within?: ReadonlySet<number> | readonly number[];
  /** The vertices an end may be snapped to: any unless given. */
  snapTo?: (vertex: Vertex) => boolean;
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
  /** The network's edges the route took, in order. */
  edges?: RouteEdge[];
  /** How far each end is, in metres, from the vertex it was snapped to. */
  snapped?: [number, number];
  /** The keys (or a hierarchy's names) of the vertices the ends were
   * snapped to, found or not, once they were. */
  ends?: [number, number];
  /** The states the search stepped from: with no rules, its vertices (in a
   * hierarchy, its vertices and names). */
  expanded?: number;
  /** Cells read for this graph so far. */
  cellsRead: number;
  /** Rounds of payload reads for this graph so far. */
  rounds: number;
}

/** Whether a search prefetches around a cell of `level`, as `prefetch` says. @internal */
export const prefetches = (prefetch: boolean | number[], level: number): boolean => (Array.isArray(prefetch) ? prefetch.includes(level) : prefetch);

const isInts = (value: unknown): value is number[] => Array.isArray(value) && value.every((x) => Number.isSafeInteger(x));

/** A road network in a graph-cells file, and the cells of it read so far. */
export class RoutingGraph {
  readonly index: MokujiIndex;
  readonly params: GraphParams;
  /** Keys a cell: a key is doc × unit + the vertex's place. @internal */
  readonly unit: number;
  /** The cells read so far, by document. @internal */
  readonly cells = new Map<number, Cell>();
  /** The cells' documents by term, as looked up. */
  private readonly termDocs: TermDocs;
  /** The documents that are coarse cells (`coarse-precisions`), of those looked up. */
  private readonly coarse = new Set<number>();
  /** The cells being read, by document: a search that needs one waits for
   * that read, rather than reading it again. @internal */
  readonly reading = new Map<number, Promise<void>>();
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
    this.termDocs = new TermDocs(index);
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
   * file has: where few vertices are, the coarse cells that hold them. */
  async cellsAround([lon, lat]: LonLat, level: number): Promise<number[]> {
    return this.cellsOf(cellsAround(lat, lon, this.params.precisions[level]!), level);
  }

  /** The documents of a level's cells named by these geohashes of its
   * precision, each in the file as itself or in the coarse cell that holds
   * it. */
  private async cellsOf(cells: string[], level: number): Promise<number[]> {
    const fine = this.termDocs.of(cells.map((g) => `${level}${g}`));
    const c = this.params.coarsePrecisions[level]!;
    if (c === this.params.precisions[level]) return fine;
    const coarse = await this.termDocs.of([...new Set(cells.map((g) => `${level}${g.slice(0, c)}`))]);
    for (const d of coarse) this.coarse.add(d);
    return [...new Set([...(await fine), ...coarse])];
  }

  /** The documents of the cells within `buffer` metres of a line, at the
   * levels asked (every level unless given), as a search kept to a corridor
   * along it takes them (`within`): each cell of a level's precision whose
   * centre is within the buffer and half the cell's diagonal of a segment,
   * so a few more than lie within it, and the coarse cells that hold them.
   * A segment longer than four buffers takes a quarter of its length
   * instead. A segment is the shorter way round the antimeridian. */
  async cellsAlong(line: LonLat[], buffer: number, levels?: number[]): Promise<number[]> {
    if (!(buffer >= 0) || !Number.isFinite(buffer)) throw new RangeError(`buffer is metres, finite and not negative: ${buffer}`);
    const all = levels ?? this.params.precisions.map((_, level) => level);
    for (const level of all) {
      if (!Number.isInteger(level) || level < 0 || level >= this.params.precisions.length) throw new RangeError(`no level ${level} in the file`);
    }
    for (const p of line) if (!(Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90)) throw new RangeError(`not a point on the earth: ${p}`);
    const docs = await Promise.all(all.map((level) => this.cellsAlongAt(line, buffer, level)));
    return [...new Set(docs.flat())];
  }

  private async cellsAlongAt(line: LonLat[], buffer: number, level: number): Promise<number[]> {
    const precision = this.params.precisions[level]!;
    const lonBits = Math.ceil((precision * 5) / 2);
    const sizeLon = 360 / 2 ** lonBits, sizeLat = 180 / 2 ** (precision * 5 - lonBits);
    const cols = 2 ** lonBits;
    const seen = new Set<number>();
    const cells: string[] = [];
    const RAD = Math.PI / 180;
    for (let i = 0; i < line.length; i++) {
      const a = line[i]!, next = line[i + 1] ?? a;
      // The shorter way round: across the antimeridian, b's longitude past ±180.
      const b: LonLat = [next[0] - a[0] > 180 ? next[0] - 360 : next[0] - a[0] < -180 ? next[0] + 360 : next[0], next[1]];
      // Metres a degree here, on a plane about the segment.
      const mx = 111320 * Math.cos(a[1] * RAD), my = 110574;
      const dx = (b[0] - a[0]) * mx, dy = (b[1] - a[1]) * my, len2 = dx * dx + dy * dy;
      const half = Math.hypot(sizeLon * mx, sizeLat * my) / 2;
      const reach = Math.max(buffer, Math.sqrt(len2) / 4) + half;
      let x0 = Math.floor((Math.min(a[0], b[0]) - reach / mx + 180) / sizeLon), x1 = Math.floor((Math.max(a[0], b[0]) + reach / mx + 180) / sizeLon);
      // Near a pole a metre is many degrees of longitude: no more than once round.
      if (!(x1 - x0 < cols)) [x0, x1] = [0, cols - 1];
      const y0 = Math.max(0, Math.floor((Math.min(a[1], b[1]) - reach / my + 90) / sizeLat)), y1 = Math.min(2 ** (precision * 5 - lonBits) - 1, Math.floor((Math.max(a[1], b[1]) + reach / my + 90) / sizeLat));
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          const id = y * cols + (((x % cols) + cols) % cols);
          if (seen.has(id)) continue;
          const cx = (x + 0.5) * sizeLon - 180, cy = (y + 0.5) * sizeLat - 90;
          const px = (cx - a[0]) * mx, py = (cy - a[1]) * my;
          const t = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
          if (Math.hypot(px - t * dx, py - t * dy) > reach) continue;
          seen.add(id);
          // Round the antimeridian, the cell of the same place.
          cells.push(geohash(cy, ((((cx + 180) % 360) + 360) % 360) - 180, precision));
        }
      }
    }
    return this.cellsOf(cells, level);
  }

  /** Reads the cells not yet read among `docs`, and those among `extra`
   * with them, in one round. A cell another search is reading is waited
   * for, not read again. */
  async load(docs: number[], extra: number[] = []): Promise<void> {
    const missing = (ds: number[]) => ds.filter((d) => !this.cells.has(d));
    const needed = missing(docs);
    if (!needed.length) return;
    const fresh = [...new Set([...needed, ...missing(extra)])].filter((d) => !this.reading.has(d));
    for (const d of fresh) if (!(d >= 0 && d < this.index.numDocs)) throw new RoutingError(`document ${d} is not in the file`);
    let read: Promise<void> | undefined;
    if (fresh.length) {
      read = (async () => {
        this.rounds++;
        try {
          const texts = await this.index.payloadSpan(fresh);
          fresh.forEach((d, i) => this.cells.set(d, this.parse(d, texts[i]!)));
        } finally {
          // A read that failed is tried again by the next search that needs it.
          for (const d of fresh) this.reading.delete(d);
        }
      })();
      for (const d of fresh) this.reading.set(d, read);
    }
    // This read too, though it may hold only cells read ahead: a failure is
    // then this search's, not a rejection no one waits for.
    const waits = new Set(needed.map((d) => this.reading.get(d)).filter((x) => x !== undefined));
    if (read) waits.add(read);
    await Promise.all(waits);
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
    const { n, e, u, r, ...payload } = value as Record<string, unknown>;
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
    const es = e as number[];
    for (let j = 0; j < es.length; j += edgeWidth) {
      const from = es[j]!;
      const to = docOf(es[j + 1]!);
      if (from < 0 || from >= vertices || to < 0 || this.levelOf(to) !== level || es[j + 2]! < 0) refuse("e");
    }
    const us = u as number[];
    for (let j = 0; j < us.length; j += 2) {
      const at = us[j]!;
      const other = docOf(us[j + 1]!);
      if (at < 0 || at >= vertices || other < 0 || this.levelOf(other) === level) refuse("u");
    }
    if ((r as number[]).some((d) => d < 0 || d >= this.index.numDocs || this.levelOf(d) !== level)) refuse("r");
    // In typed arrays, and the payload without the profile's keys: a long
    // drive reads thousands of cells, which as parsed would hold several
    // times as much.
    return {
      level,
      n: Float64Array.from(n as number[]),
      e: Float64Array.from(es),
      out: Lists.of(vertices, es.length / edgeWidth, (i) => es[i * edgeWidth]!, (i) => i * edgeWidth),
      up: Lists.of(vertices, us.length / 2, (i) => us[i * 2]!, (i) => us[i * 2 + 1]!),
      r: r as number[],
      payload,
    };
  }

  /** A vertex's keys, its own then those of the same place at the other
   * levels, where its cell is read; null where it is not. For rules that
   * know a vertex by one key and meet it by another. */
  keysOf(key: number): number[] | null {
    const cell = this.cells.get(Math.floor(key / this.unit));
    return cell ? [key, ...(cell.up.get(key % this.unit) ?? [])] : null;
  }

  /** A vertex of a cell read, for the application's rules. @internal */
  vertex(key: number): Vertex {
    const cell = this.cells.get(Math.floor(key / this.unit))!;
    const place = key % this.unit;
    return new CellVertex("network", key, cell.level, place, cell.payload, cell.n, this.params.vertexWidth, cell.up);
  }

  /** The vertex of the cells read among `docs` nearest a point, and how far
   * it is; with `to`, the nearest of those it takes. `docs` are as
   * `cellsAround` gives them for the point: a coarse cell's vertices are
   * taken only in the 3 × 3 cells of its level's precision around the point,
   * so that an end snaps no further than it would were every cell of that
   * precision, and a cell is known to be coarse by that lookup. */
  nearest(p: LonLat, docs: number[], to?: (vertex: Vertex) => boolean): { key: number; m: number } | null {
    const w = this.params.vertexWidth;
    let best: { key: number; m: number } | null = null;
    const around = new Map<number, Set<string>>();
    for (const d of docs) {
      const cell = this.cells.get(d)!;
      const n = cell.n;
      let inside: Set<string> | undefined;
      const precision = this.params.precisions[cell.level]!;
      if (this.coarse.has(d)) {
        inside = around.get(cell.level);
        if (!inside) around.set(cell.level, (inside = new Set(cellsAround(p[1], p[0], precision))));
      }
      for (let i = 0; i < n.length; i += w) {
        const m = metres(p, [n[i]! / 1e6, n[i + 1]! / 1e6]);
        if (best && m >= best.m) continue;
        if (inside && !inside.has(geohash(n[i + 1]! / 1e6, n[i]! / 1e6, precision))) continue;
        const key = d * this.unit + i / w;
        if (!to || to(this.vertex(key))) best = { key, m };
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
    for (const d of options.within ?? []) {
      if (!Number.isSafeInteger(d) || d < 0 || d >= this.index.numDocs) throw new RangeError(`within has ${d}, not a document of the file`);
    }
  }

  /** Checks the options both searches take, and snaps each end to the
   * nearest vertex of the cells around it; null if there is none. @internal */
  async snap(from: LonLat, to: LonLat, options: RouteOptions): Promise<[{ key: number; m: number }, { key: number; m: number }] | null> {
    this.check(from, to, options);
    const { snapLevels = this.params.precisions.map((_, level) => level) } = options;
    const aroundAll = async (p: LonLat) => [...new Set((await Promise.all(snapLevels.map((level) => this.cellsAround(p, level)))).flat())];
    const [around, aroundTo] = await Promise.all([aroundAll(from), aroundAll(to)]);
    await this.load([...around, ...aroundTo]);
    const a = this.nearest(from, around, options.snapTo);
    const b = this.nearest(to, aroundTo, options.snapTo);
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
    // The bound from a key, in a cell read, without its point as an array.
    const boundOf = (key: number) => {
      const c = this.cells.get(Math.floor(key / this.unit))!;
      const i = (key % this.unit) * this.params.vertexWidth;
      return metresBetween(c.n[i]! / 1e6, c.n[i + 1]! / 1e6, goal[0], goal[1]) * perMetre;
    };
    // Measured from the points asked for, and from the vertices they were
    // snapped to, so that an end further than a radius from its road still
    // starts on it, and cells chosen by a radius about the points (as an
    // application reads ahead) are followed as far as it says.
    const ends = [from, this.point(a.key), to, goal];
    const near = (p: LonLat, level: number) => {
      const r = level === 0 ? Infinity : (radius[level] ?? Infinity);
      return r === Infinity || ends.some((q) => within(p, q, r));
    };
    // The levels followed everywhere, whose vertices need no point to say so.
    const everywhere = this.params.precisions.map((_, level) => level === 0 || (radius[level] ?? Infinity) === Infinity);
    // The goal is reached at any of its keys.
    const goalCell = this.cells.get(Math.floor(b.key / this.unit))!;
    const goalKeys = new Set([b.key, ...(goalCell.up.get(b.key % this.unit) ?? [])]);

    // A state is a key, or with rules a key and the application's state,
    // numbered as met; what is kept of each is in typed arrays (states.ts),
    // so that a long route fits in a Worker's memory. The file's own
    // transitions are rules too, asked before the application's.
    const rules = searchRules({ network: this.params, keysOf: (k) => this.keysOf(k) }, options.transitions, options.rules);
    // The step a rule is asked about, changed for each (Step).
    const step = new SearchStep();
    const states = new States(!!rules);
    const startState = rules?.start(this.vertex(a.key));
    const start = states.make(a.key, startState, rules ? rules.id(startState) : undefined);
    states.best[start] = 0;
    const heap = new StateHeap();
    heap.push(bound(this.point(a.key)), 0, start);
    let found = -1;
    let reason = "not connected";
    let expanded = 0;
    // Kept in a pool and filled in for each state expanded, so that a long
    // search makes none per step.
    type Move = { next: number; cost: number; kind: "edge" | "level"; index: number; ns: number };
    const pool: Move[] = [];
    let count = 0;
    const move = (next: number, cost: number, kind: "edge" | "level", index: number) => {
      let m = pool[count];
      if (!m) pool.push((m = { next, cost, kind, index, ns: -1 }));
      else {
        m.next = next;
        m.cost = cost;
        m.kind = kind;
        m.index = index;
        m.ns = -1;
      }
      count++;
    };
    const ew = this.params.edgeWidth;
    const inside = options.within ? new Set(options.within) : null;
    while (heap.size) {
      const s = heap.pop();
      const g = heap.popped;
      if (g > states.best[s]!) continue;
      const key = states.key[s]!;
      if (goalKeys.has(key)) {
        found = s;
        break;
      }
      expanded++;
      const doc = Math.floor(key / this.unit);
      const cell = this.cells.get(doc)!;
      const i = key % this.unit;
      // The point only where a radius needs it.
      let p: LonLat | undefined;
      const nearHere = (level: number) => everywhere[level] || near((p ??= this.point(key)), level);
      // Down to a finer level only where that level is followed; the level is
      // the key's document's, known without reading its cell.
      count = 0;
      for (let x = cell.up.start(i), xe = cell.up.end(i); x < xe; x++) {
        const next = cell.up.at(x);
        const nextDoc = Math.floor(next / this.unit);
        if (inside && !inside.has(nextDoc)) continue;
        const level = this.levelOf(nextDoc);
        if (level < cell.level || nearHere(level)) move(next, 0, "level", -1);
      }
      if (nearHere(cell.level)) {
        for (let x = cell.out.start(i), xe = cell.out.end(i); x < xe; x++) {
          const j = cell.out.at(x);
          const next = cell.e[j + 1]!;
          if (inside && !inside.has(Math.floor(next / this.unit))) continue;
          move(next, cell.e[j + 2]!, "edge", j);
        }
      }
      // Each move as a state, past the application's rules.
      let from: Vertex | undefined;
      // A move taken is one given a state (`ns`); the others keep -1. No
      // array of them: emptying one for each state expanded costs more than
      // the search's own work.
      let taken = 0;
      let unread = false;
      for (let x = 0; x < count; x++) {
        const m = pool[x]!;
        let cost = m.cost;
        let ns: number;
        if (rules) {
          from ??= this.vertex(key);
          step.from = from;
          step.to = m.next;
          step.kind = m.kind;
          step.cost = cost;
          step.set(m.index < 0 ? null : cell.e, m.index, ew);
          step.cell = cell.payload;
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
        if (!unread && !this.cells.has(Math.floor(m.next / this.unit))) unread = true;
      }
      if (!taken) continue;
      // Most steps have nothing to read: they go on without waiting.
      if (unread) {
        const docs: number[] = [];
        for (let x = 0; x < count; x++) if (pool[x]!.ns >= 0) docs.push(Math.floor(pool[x]!.next / this.unit));
        const ahead = prefetches(prefetch, cell.level) ? (inside ? cell.r.filter((d) => inside.has(d)) : cell.r) : [];
        await this.load(docs, ahead);
      }
      if (this.cells.size - before > maxCells) {
        reason = `gave up after ${maxCells} cells`;
        break;
      }
      for (let x = 0; x < count; x++) {
        const m = pool[x]!;
        if (m.ns < 0) continue;
        const ng = g + m.cost;
        if (ng >= states.best[m.ns]!) continue;
        const nextCell = this.cells.get(Math.floor(m.next / this.unit));
        if (!nextCell || (m.next % this.unit) * this.params.vertexWidth >= nextCell.n.length) {
          throw new RoutingError(`key ${m.next} names no vertex`);
        }
        states.best[m.ns] = ng;
        states.prev[m.ns] = s;
        states.prevDoc[m.ns] = m.index < 0 ? -1 : doc;
        states.prevIndex[m.ns] = m.index;
        heap.push(ng + boundOf(m.next), ng, m.ns);
      }
    }
    if (found < 0) return { found: false, reason, snapped: [a.m, b.m], ends: [a.key, b.key], expanded, ...tally() };
    const path = [found];
    for (let x = found; states.prev[x]! >= 0; ) {
      x = states.prev[x]!;
      path.push(x);
    }
    path.reverse();
    // `keys` and `line` list a vertex once where the route stays at it (as
    // with rules, round a loop in another state); `edges` lists every edge.
    const keys: number[] = [];
    const edges: RouteEdge[] = [];
    const line: LonLat[] = [];
    for (const x of path) {
      const k = states.key[x]!;
      const d = states.prevDoc[x]!;
      if (d >= 0) {
        const c = this.cells.get(d)!;
        const j = states.prevIndex[x]!;
        const fromKey = d * this.unit + c.e[j]!;
        edges.push({ from: fromKey, to: k, level: c.level, points: [this.point(fromKey), this.point(k)], cost: c.e[j + 2]!, index: j, extra: numbersOf(c.e, j + 3, j + ew) });
      }
      if (keys[keys.length - 1] !== k) keys.push(k);
      const pt = this.point(k);
      const last = line[line.length - 1];
      if (!last || last[0] !== pt[0] || last[1] !== pt[1]) line.push(pt);
    }
    return { found: true, cost: states.best[found]!, keys, line, edges, snapped: [a.m, b.m], ends: [a.key, b.key], expanded, ...tally() };
  }
}
