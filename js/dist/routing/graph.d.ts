import { MokujiIndex } from "../mokuji.js";
import type { OpenOptions } from "../mokuji.js";
import type { GraphParams, LonLat } from "./profile.js";
import { Lists } from "./states.js";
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
export declare class CellVertex implements Vertex {
    readonly source: "network" | "hierarchy";
    readonly key: number;
    readonly level: number;
    readonly place: number;
    readonly payload: Readonly<Record<string, unknown>>;
    /** Its cell's `n` (or a hierarchy's `p`), of `width` numbers a vertex. */
    private readonly table;
    private readonly width;
    /** Its cell's keys at the other levels, by place. */
    private readonly up;
    private keysMade?;
    private numbersMade?;
    private pointMade?;
    constructor(source: "network" | "hierarchy", key: number, level: number, place: number, payload: Readonly<Record<string, unknown>>, 
    /** Its cell's `n` (or a hierarchy's `p`), of `width` numbers a vertex. */
    table: Float64Array, width: number, 
    /** Its cell's keys at the other levels, by place. */
    up: Lists, point?: LonLat);
    get keys(): number[];
    get numbers(): number[];
    get point(): LonLat;
    number(j: number): number;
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
export declare class SearchStep implements Step {
    from: Vertex;
    to: number;
    kind: Step["kind"];
    cost: number;
    index: number;
    cell: Readonly<Record<string, unknown>>;
    private e;
    private width;
    /** The edge's numbers: `width` of `e` from `index`; none for `e` null. */
    set(e: Float64Array | null, index: number, width: number): void;
    get numbers(): number[];
    number(j: number): number;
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
    step(state: S, step: Step): {
        state: S;
        cost?: number;
    } | null;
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
export declare const prefetches: (prefetch: boolean | number[], level: number) => boolean;
/** A road network in a graph-cells file, and the cells of it read so far. */
export declare class RoutingGraph {
    readonly index: MokujiIndex;
    readonly params: GraphParams;
    /** Keys a cell: a key is doc × unit + the vertex's place. @internal */
    readonly unit: number;
    /** The cells read so far, by document. @internal */
    readonly cells: Map<number, Cell>;
    /** The cells' documents by term, as looked up. */
    private readonly termDocs;
    /** The documents that are coarse cells (`coarse-precisions`), of those looked up. */
    private readonly coarse;
    /** The cells being read, by document: a search that needs one waits for
     * that read, rather than reading it again. @internal */
    readonly reading: Map<number, Promise<void>>;
    /** Rounds of payload reads so far. */
    rounds: number;
    /** Opens a graph-cells file. The dictionary is held, so that looking up the
     * cells around an end reads nothing more. */
    static open(source: Parameters<typeof MokujiIndex.open>[0], options?: OpenOptions): Promise<RoutingGraph>;
    /** A graph over a file already open; a RoutingError if it does not follow
     * graph-cells or its parameters are not usable. */
    constructor(index: MokujiIndex);
    /** The level a document's cell is at. */
    levelOf(doc: number): number;
    /** The point of a vertex in a cell already read. */
    point(key: number): LonLat;
    /** The documents of the cells of a level around a point (3 × 3), those the
     * file has: where few vertices are, the coarse cells that hold them. */
    cellsAround([lon, lat]: LonLat, level: number): Promise<number[]>;
    /** The documents of a level's cells named by these geohashes of its
     * precision, each in the file as itself or in the coarse cell that holds
     * it. */
    private cellsOf;
    /** The documents of the cells within `buffer` metres of a line, at the
     * levels asked (every level unless given), as a search kept to a corridor
     * along it takes them (`within`): each cell of a level's precision whose
     * centre is within the buffer and half the cell's diagonal of a segment,
     * so a few more than lie within it, and the coarse cells that hold them.
     * A segment longer than four buffers takes a quarter of its length
     * instead. A segment is the shorter way round the antimeridian. */
    cellsAlong(line: LonLat[], buffer: number, levels?: number[]): Promise<number[]>;
    private cellsAlongAt;
    /** Reads the cells not yet read among `docs`, and those among `extra`
     * with them, in one round. A cell another search is reading is waited
     * for, not read again. */
    load(docs: number[], extra?: number[]): Promise<void>;
    private parse;
    /** A vertex's keys, its own then those of the same place at the other
     * levels, where its cell is read; null where it is not. For rules that
     * know a vertex by one key and meet it by another. */
    keysOf(key: number): number[] | null;
    /** A vertex of a cell read, for the application's rules. @internal */
    vertex(key: number): Vertex;
    /** The vertex of the cells read among `docs` nearest a point, and how far
     * it is; with `to`, the nearest of those it takes. `docs` are as
     * `cellsAround` gives them for the point: a coarse cell's vertices are
     * taken only in the 3 × 3 cells of its level's precision around the point,
     * so that an end snaps no further than it would were every cell of that
     * precision, and a cell is known to be coarse by that lookup. */
    nearest(p: LonLat, docs: number[], to?: (vertex: Vertex) => boolean): {
        key: number;
        m: number;
    } | null;
    /** Checks the ends and the options both searches take. @internal */
    check(from: LonLat, to: LonLat, options: RouteOptions): void;
    /** Checks the options both searches take, and snaps each end to the
     * nearest vertex of the cells around it; null if there is none. @internal */
    snap(from: LonLat, to: LonLat, options: RouteOptions): Promise<[{
        key: number;
        m: number;
    }, {
        key: number;
        m: number;
    }] | null>;
    /** The cheapest route between two points, each snapped to the nearest
     * vertex of the cells around it. */
    route(from: LonLat, to: LonLat, options?: RouteOptions): Promise<Route>;
}
