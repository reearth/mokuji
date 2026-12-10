import { MokujiIndex } from "../mokuji.js";
import type { OpenOptions } from "../mokuji.js";
import type { Route, RouteOptions, RoutingGraph } from "./graph.js";
import type { HierarchyParams, LonLat } from "./profile.js";
/** Contraction hierarchies over a network's upper levels, in a graph-ch file
 * bound to the network's, and what of it has been read. */
export declare class RoutingHierarchy {
    readonly index: MokujiIndex;
    readonly params: HierarchyParams;
    readonly graph: RoutingGraph;
    private readonly cells;
    private readonly unpacks;
    /** Rounds of payload reads of this file so far. */
    rounds: number;
    /** Opens a graph-ch file over `graph`'s network. The dictionary is held. */
    static open(source: Parameters<typeof MokujiIndex.open>[0], graph: RoutingGraph, options?: OpenOptions): Promise<RoutingHierarchy>;
    /** A hierarchy over a file already open; a RoutingError if it does not
     * follow graph-ch, its parameters are not usable, or it is not bound to
     * `graph`'s file, so that its keys may be another network's. */
    constructor(index: MokujiIndex, graph: RoutingGraph);
    /** The core's document. */
    get core(): number;
    /** Reads the cells not yet read among `docs`, in one round. */
    load(docs: number[]): Promise<void>;
    private parse;
    /** Reads the unpack documents not yet read among `docs`, in one round. */
    private loadUnpack;
    /** The documents of the hierarchy's cells within `r` metres of a point. */
    private cover;
    /** The document of the vertex named `name`, whose point is `point`: its
     * cell, or the core. */
    private docOf;
    /** The cheapest route between two points, as `RoutingGraph.route` finds it,
     * with the network's upper levels searched through the hierarchy. The
     * levels below them are followed only near the ends, so `radius` has to
     * give each of them a finite one. */
    route(from: LonLat, to: LonLat, options?: RouteOptions): Promise<Route>;
}
