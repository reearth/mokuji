import { MokujiIndex } from "../mokuji.js";
import type { OpenOptions } from "../mokuji.js";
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
export declare class Heap<T extends [number, ...unknown[]]> {
    private items;
    get size(): number;
    push(item: T): void;
    pop(): T;
}
/** A road network in a graph-cells file, and the cells of it read so far. */
export declare class RoutingGraph {
    readonly index: MokujiIndex;
    readonly params: GraphParams;
    /** Keys a cell: a key is doc × unit + the vertex's place. @internal */
    readonly unit: number;
    /** The cells read so far, by document. @internal */
    readonly cells: Map<number, Cell>;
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
     * file has. */
    cellsAround([lon, lat]: LonLat, level: number): Promise<number[]>;
    /** Reads the cells not yet read among `docs`, and those among `extra`
     * with them, in one round. */
    load(docs: number[], extra?: number[]): Promise<void>;
    private parse;
    /** The vertex of the cells read among `docs` nearest a point, and how far it is. */
    nearest(p: LonLat, docs: number[]): {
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
