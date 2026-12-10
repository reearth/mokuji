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
    /** Coarse cells where few vertices are: for each level, a geohash length
     * from 1 to its precision (the same, for none), and the most vertices of
     * a level a coarse cell holds. A level's vertices in a cell of its coarse
     * length are in that one cell where they number `most` or fewer, so that
     * a sparse place is a few documents and not many. A hierarchy over the
     * file cannot be written. */
    coarse?: {
        precisions: number[];
        most: number;
    };
    /** The rest of the metadata. The tokenizer is `identity` and the profile
     * graph-cells, whatever this says. */
    metadata: Omit<Metadata, "tokenizerId" | "profile">;
}
/** Where a network's vertices go in its graph-cells file: what the writers of
 * the file and of a hierarchy over it both need, so that they agree on every
 * key. Checks the input, and refuses what cannot be written. */
export declare function layout(input: GraphInput): {
    written: (readonly [number, number])[];
    at: (v: number) => LonLat;
    levelsOf: Set<number>[];
    members: Map<string, number[]>;
    terms: string[];
    docOf: Map<string, number>;
    docAt: (lon: number, lat: number, level: number) => number | undefined;
    cellOf: (v: number, level: number) => string;
    placeAt: Map<string, number>;
    key: (level: number, v: number) => number;
    unit: number;
    localBits: number;
    vertexWidth: number;
    edgeWidth: number;
    vertexExtra: number[][];
    coarsePrecisions: number[];
};
/** The file, with `cost-per-km` the most the edges allow (PROFILES.md): every
 * edge costs at least its ends' distance times it. Left out when an edge
 * between two points costs nothing. Edges keep their order within a cell. */
export declare function writeGraph(input: GraphInput): Promise<Uint8Array>;
