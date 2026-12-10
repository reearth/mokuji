import type { Metadata } from "../writer.js";
import type { CostUnit, LonLat } from "./profile.js";
/** One directed edge. A road driven both ways is two. */
export interface EdgeInput {
    /** The vertex it leaves, by its place in `points`. */
    from: number;
    /** The vertex it goes to. */
    to: number;
    /** A non-negative integer, in the graph's `cost` unit. */
    cost: number;
    /** The level it is at: 0 for the roads a long route keeps to. */
    level: number;
    /** Integers the application adds after the profile's three, as many for
     * every edge. */
    extra?: number[];
}
/** What a graph-cells file is written from. */
export interface GraphInput {
    /** The vertices' points. */
    points: LonLat[];
    /** Integers the application adds after a vertex's point, as many for every
     * vertex, in the order of `points`. */
    vertexExtra?: number[][];
    edges: EdgeInput[];
    /** The geohash length of each level's cells, 1 to 12; one to ten levels. */
    precisions: number[];
    /** The unit of the edges' costs. */
    cost: CostUnit;
    /** The bits of a key that number a vertex within its cell: 20 unless given. */
    localBits?: number;
    /** The rest of the metadata. The tokenizer is `identity` and the profile
     * graph-cells, whatever this says. */
    metadata: Omit<Metadata, "tokenizerId" | "profile">;
}
/** The file, with `cost-per-km` the most the edges allow (PROFILES.md): every
 * edge costs at least its ends' distance times it. Left out when an edge
 * between two points costs nothing. Edges keep their order within a cell. */
export declare function writeGraph(input: GraphInput): Promise<Uint8Array>;
