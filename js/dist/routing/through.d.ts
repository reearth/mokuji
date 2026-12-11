import type { Route, RouteEdge, RouteOptions } from "./graph.js";
import type { LonLat } from "./profile.js";
/** A route through two points or more, or the leg that has none. */
export interface RouteThrough {
    found: boolean;
    /** Why the leg without a route has none. */
    reason?: string;
    /** The leg without a route, from 0. */
    leg?: number;
    /** Each leg's route, in order, found or not. */
    legs: Route[];
    /** The legs' costs added up. */
    cost?: number;
    /** The keys passed, each leg's after the one before; a key listed once
     * where two legs meet at it, and both where they meet at a vertex by its
     * keys at two levels, as where a route changes level. */
    keys?: number[];
    /** The vertices' points, as `keys`. */
    line?: LonLat[];
    /** The edges taken, every leg's. */
    edges?: RouteEdge[];
    /** Where each leg starts in `edges` and in `line`. */
    starts?: {
        edge: number;
        point: number;
    }[];
    /** Cells read and rounds, once every leg was searched. */
    cellsRead: number;
    rounds: number;
}
/** What routes between two points: a RoutingGraph or a RoutingHierarchy. */
export interface Router {
    route(from: LonLat, to: LonLat, options?: RouteOptions): Promise<Route>;
}
/**
 * The route through `points`, in order, each leg searched as `route` is, all
 * at once. A leg starts afresh at its point: the rules' state, and the link
 * a route arrived by, are not carried over it, so that a route may turn back
 * at a point on the way. The legs share the reader, so `maxCells` counts the
 * cells every leg has read: give it for the whole route.
 */
export declare function routeThrough(router: Router, points: readonly LonLat[], options?: RouteOptions): Promise<RouteThrough>;
