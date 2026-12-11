import { MokujiIndex } from "../mokuji.js";
import type { OpenOptions } from "../mokuji.js";
import type { RouteEdge, RoutingGraph } from "./graph.js";
import type { LonLat } from "./profile.js";
/** The profile's identifier (a candidate, not yet registered). */
export declare const LINES_PROFILE = "graph-lines";
/** An attribute of an edge, as the file has it: the application's. */
export type LineAttribute = string | number | null;
/** An edge of a route, as its line file tells it. */
export interface LineEdge {
    /** Where it starts in the route's `line`, by index. */
    at: number;
    /** Its attributes (an entry of the document's `a`), or null for none. */
    attributes: LineAttribute[] | null;
    /** Its item's numbers before the points, the attribute's place first:
     * the rest are the application's. */
    head: number[];
}
/** A route's line along its edges, and its edges. */
export interface RouteLine {
    line: LonLat[];
    edges: LineEdge[];
}
/** A document, as read: an item for each edge of its cell, and the attributes. */
interface LineDoc {
    l: (number[] | number)[];
    a: LineAttribute[][];
}
/** A graph-lines file over a network, and the documents of it read so far. */
export declare class RoutingLines {
    readonly index: MokujiIndex;
    readonly graph: RoutingGraph;
    /** Numbers of an item before its points. */
    readonly head: number;
    /** The documents read so far. @internal */
    readonly docs: Map<number, LineDoc>;
    /** Rounds of payload reads of this file so far. */
    rounds: number;
    /** Opens a graph-lines file bound to `graph`'s network. */
    static open(source: Parameters<typeof MokujiIndex.open>[0], graph: RoutingGraph, options?: OpenOptions): Promise<RoutingLines>;
    /** Lines over a file already open; a RoutingError if it is not graph-lines,
     * or not bound to `graph`'s network. */
    constructor(index: MokujiIndex, graph: RoutingGraph);
    /** Reads the documents not yet read among `docs`, in one round. */
    private load;
    private parse;
    /**
     * The line along a route's edges, and each edge's attributes: the
     * documents of the cells its edges start in and end in, read in one round,
     * and, for an item of 0, the network's cell of its edge's end where it is
     * not read. Every edge needs its place (`index`): one unpacked from a
     * hierarchy without `places` has none, and is refused.
     */
    follow(edges: readonly RouteEdge[]): Promise<RouteLine>;
}
export {};
