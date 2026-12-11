import type { Metadata } from "../writer.js";
import { MokujiIndex } from "../mokuji.js";
import type { CostUnit, LonLat } from "./profile.js";
import type { LineAttribute } from "./lines.js";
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
    /** Its link (PROFILES.md, "Links and transitions"): an integer naming the
     * stretch of the network it is part of, 0 for none. Written, with
     * `edge-link` 3, when an edge has one or the input has transitions or
     * sequences: the application's numbers then start at 4. */
    link?: number;
    /** Integers the application adds after the profile's three, as many for
     * every edge. */
    extra?: number[];
}
/** What a transition at a vertex adds (PROFILES.md, `t`). */
export interface TransitionInput {
    /** The vertex, by its place in `points`. */
    at: number;
    /** The link arrived by, and the link left by. */
    from: number;
    to: number;
    /** What the move adds to a route's cost, or −1 for a move not to be made. */
    cost: number;
}
/** A sequence of transitions that counts only made in turn (PROFILES.md, `q`). */
export interface SequenceInput {
    /** An integer naming it, unique among the input's sequences. */
    id: number;
    /** Its steps, in order: each a transition at a vertex. */
    steps: {
        at: number;
        from: number;
        to: number;
    }[];
    /** What the whole sequence adds, or −1 for one not to be made. */
    cost: number;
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
    /** What transitions at the vertices add. */
    transitions?: TransitionInput[];
    /** Sequences of transitions. */
    sequences?: SequenceInput[];
    /** Where a vertex says a route may turn back at it (`turn-back`): a place
     * among a vertex's numbers, 2 or more (the first of `vertexExtra` is 2),
     * and a mask. Without it, a route turns back anywhere. */
    turnBack?: {
        place: number;
        mask: number;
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
    linked: boolean;
    edgePlace: Int32Array<ArrayBuffer>;
};
/** The file, with `cost-per-km` the most the edges allow (PROFILES.md): every
 * edge costs at least its ends' distance times it. Left out when an edge
 * between two points costs nothing. Edges keep their order within a cell. */
export declare function writeGraph(input: GraphInput): Promise<Uint8Array>;
/** The network file given, opened, once it is known to be the one `input`
 * writes, cell for cell, and to have a digest to bind to; and the source
 * entry that binds a file to it. Its payloads are compared, not its bytes,
 * which a deflate on another runtime may write differently. @internal */
export declare function boundNetwork(input: GraphInput, network: Uint8Array): Promise<{
    index: MokujiIndex;
    source: NonNullable<Metadata["sources"]>[number];
}>;
/** An edge's line and what it is called, for writeLines. */
export interface LineInput {
    /** The points strictly between its ends, from its start. */
    points?: LonLat[];
    /** Its attributes, such as its road's name: the application's. */
    attributes?: LineAttribute[] | null;
    /** The application's numbers in its item's head after the attribute's
     * place: `head` − 1 of them. */
    head?: number[];
}
/** How a graph-lines file is written. */
export interface LinesOptions {
    /** Numbers of an item before its points: 1 unless given. */
    head?: number;
    /** Whether an edge whose line is another's the other way, with the same
     * attributes and head, names that one's item (n, 1 or more) rather than
     * repeat it: true unless given. */
    reverse?: boolean;
    /** The metadata, but for the source the network is, which is added. */
    metadata?: Omit<Metadata, "tokenizerId" | "profile" | "sources"> & {
        sources?: Metadata["sources"];
    };
}
/** A graph-lines file (PROFILES.md, Candidates) of the network `input`
 * describes, bound to `network`, the file writeGraph wrote from it: `lines`
 * has one for each of `input.edges`, in its order. */
export declare function writeLines(input: GraphInput, network: Uint8Array, lines: LineInput[], options?: LinesOptions): Promise<Uint8Array>;
