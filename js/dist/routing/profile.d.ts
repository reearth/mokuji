import type { MokujiIndex } from "../mokuji.js";
/** The profile's identifier in the registry. */
export declare const PROFILE = "graph-cells";
/** Longitude and latitude, in degrees. */
export type LonLat = [number, number];
/** The units an edge's cost may be in. */
export type CostUnit = "ds" | "dm";
/** A graph-cells file's parameters, as PROFILES.md names them. */
export interface GraphParams {
    /** The geohash length of each level's cells. */
    precisions: number[];
    /** The geohash length of each level's coarse cells, where few vertices
     * are: its precision where the level has none. */
    coarsePrecisions: number[];
    /** Each level's first document. */
    levelStarts: number[];
    /** The bits of a key that number a vertex within its cell. */
    localBits: number;
    /** Numbers a vertex takes in `n`. */
    vertexWidth: number;
    /** Numbers an edge takes in `e`. */
    edgeWidth: number;
    /** The unit of an edge's cost: tenths of a second, or decimetres. */
    cost: CostUnit;
    /** A lower bound on the cost of a kilometre as the crow flies, or null. */
    costPerKm: number | null;
}
/** A file this engine cannot search, or a payload not in the profile's form. */
export declare class RoutingError extends Error {
    constructor(message: string);
}
/** The parameters of a file that follows graph-cells, or a RoutingError
 * saying why it cannot be searched: another profile, or parameters missing or
 * out of range. Parameters the profile does not name are ignored. */
export declare function paramsOf(index: MokujiIndex): GraphParams;
/** Metres between two points along a sphere of radius 6,371 km, the distance
 * `cost-per-km` bounds edges over (PROFILES.md). */
export declare function metres([lon1, lat1]: LonLat, [lon2, lat2]: LonLat): number;
/** metres(), from the four numbers: for a search, without an array a point. */
export declare function metresBetween(lon1: number, lat1: number, lon2: number, lat2: number): number;
/** Whether two points are within `r` metres by metres(): the distance along
 * the sphere is never less than the difference in latitude, so points
 * further apart than that by latitude alone are not, without the
 * trigonometry (a search asks for each vertex it expands). */
export declare function within(p: LonLat, q: LonLat, r: number): boolean;
/** The hierarchy profile's identifier in the registry. */
export declare const HIERARCHY_PROFILE = "graph-ch";
/** A graph-ch file's parameters, as PROFILES.md names them. */
export interface HierarchyParams {
    /** How many of the network's levels, from 0, the hierarchy is over. */
    levels: number;
    /** The geohash length of its cells. */
    precision: number;
    /** The first unpack document; the core's is the one before. */
    unpackStart: number;
    /** Numbers a vertex takes in `p`. */
    vertexWidth: number;
    /** Numbers an edge takes in `e`. */
    edgeWidth: number;
    /** Numbers an original edge takes in `o`. */
    originalWidth: number;
    /** What the hierarchy's costs are: the network's own, or the
     * application's weights of them (`weighed`). */
    costs: "network" | "weighed";
}
/** The parameters of a file that follows graph-ch, or a RoutingError saying
 * why it cannot be searched. Parameters the profile does not name are
 * ignored. */
export declare function hierarchyParamsOf(index: MokujiIndex): HierarchyParams;
