import { MokujiIndex } from "../mokuji.js";
import type { OpenOptions } from "../mokuji.js";
import { Lists } from "./states.js";
import type { Route, RouteOptions, RoutingGraph } from "./graph.js";
import type { HierarchyParams, LonLat } from "./profile.js";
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
export declare class RoutingHierarchy {
    readonly index: MokujiIndex;
    readonly params: HierarchyParams;
    readonly graph: RoutingGraph;
    /** The cells read so far, by document. @internal */
    readonly cells: Map<number, HierarchyCell>;
    /** The cells' documents by term, as looked up. */
    private readonly termDocs;
    private readonly unpacks;
    /** Rounds of payload reads of this file so far. */
    rounds: number;
    /** Opens a graph-ch file over `graph`'s network. The dictionary is held. */
    static open(source: Parameters<typeof MokujiIndex.open>[0], graph: RoutingGraph, options?: OpenOptions): Promise<RoutingHierarchy>;
    /** A hierarchy over a file already open; a RoutingError if it does not
     * follow graph-ch, its parameters are not usable, or it is not bound to
     * `graph`'s file, so that its keys may be another network's. `core`, read
     * from this file by readCore, is not read again. */
    constructor(index: MokujiIndex, graph: RoutingGraph, core?: HierarchyCore);
    /** Reads a graph-ch file's core, in a round of its own, for hierarchies
     * over the file to share (the constructor's `core`). */
    static readCore(index: MokujiIndex): Promise<HierarchyCore>;
    /** The core's document. */
    get core(): number;
    /** Reads the cells not yet read among `docs`, in one round. */
    load(docs: number[]): Promise<void>;
    /** Reads the unpack documents not yet read among `docs`, in one round. */
    private loadUnpack;
    /** The vertex nearest a point among those in the cells `terms`, by its
     * name: in their documents (read), and in the core. */
    private nearest;
    /** The vertex at place `i` of a cell read, at point `q`. */
    private vertexIn;
    /** The point of the vertex named `name`, in one of the cells `docs` (read). */
    private pointIn;
    /** The terms of the hierarchy's cells within `r` metres of a point, read
     * or not: with `r` 0, the cell holding it and the eight around. */
    private termsAround;
    /** The documents of the hierarchy's cells within `r` metres of a point,
     * and a cell further: those a search through it reads about an end, for
     * an application that reads them ahead. */
    cellsNear(point: LonLat, r: number): Promise<number[]>;
    /** The document of the vertex named `name`, whose point is `point`: its
     * cell, or the core. */
    private docOf;
    /** The cheapest route between two points, as `RoutingGraph.route` finds it,
     * with the network's upper levels searched through the hierarchy. The
     * levels below them are followed only near the ends, so `radius` has to
     * give each of them a finite one. Over every level, the network's file is
     * not read, unless `snapLevels` asks it to snap the ends. */
    route(from: LonLat, to: LonLat, options?: RouteOptions): Promise<Route>;
}
