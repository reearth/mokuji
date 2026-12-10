import type { Metadata } from "../writer.js";
import type { GraphInput } from "./write.js";
/** How a hierarchy is built. */
export interface HierarchyOptions {
    /** How many of the network's levels, from 0, it is over: 1 unless given. */
    levels?: number;
    /** The geohash length of its cells: 5 unless given. */
    precision?: number;
    /** How many vertices are left uncontracted, the core, which a long search
     * reads whole: 2,000 unless given, or every vertex in a network smaller. */
    core?: number;
    /** The metadata, but for the source the network is, which is added. The
     * tokenizer is `identity` and the profile graph-ch, whatever this says. */
    metadata?: Omit<Metadata, "tokenizerId" | "profile" | "sources"> & {
        sources?: Metadata["sources"];
    };
}
/** A hierarchy over the network `input` describes, bound to `network`, the
 * graph-cells file `writeGraph` wrote from the same input. */
export declare function writeHierarchy(input: GraphInput, network: Uint8Array, options?: HierarchyOptions): Promise<Uint8Array>;
