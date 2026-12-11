import type { Rules, Vertex } from "./graph.js";
import type { GraphParams, HierarchyParams } from "./profile.js";
/** How a search keeps to a file's transitions and `turn-back`. */
export interface TransitionOptions {
    /** Whether to keep to the transitions; true unless given. Through a
     * hierarchy built over them they are always kept to, and false is refused. */
    links?: boolean;
    /** Whether to keep to `turn-back`; true unless given, and as `links`
     * through a hierarchy. */
    turnBack?: boolean;
    /** What a transition or a sequence adds, as the application weighs it:
     * asked for each move a `t` entry names and each sequence made, with what
     * the file says (0 or more) and the vertex it is at, it gives a cost no
     * less than 0, or null for a move not to be made. What the file says
     * unless given. A move no entry names adds nothing and is not asked
     * about, nor is one the file bars (−1). */
    cost?: (added: number, at: Vertex) => number | null;
}
/** A route's state: the link it arrived by, the keys of the vertex it
 * arrived from, and the sequences it is along, as [sequence, next step]. */
interface State {
    link: number;
    back: number[];
    along: number[][];
    /** Its id, once asked: a state is never changed after it is made. */
    id?: string;
}
/**
 * The sequences a route is along after arriving by `link` and leaving by
 * `out` at a vertex with these steps, and what those it makes add; null if
 * one of them bars the move (PROFILES.md: a route along step k that makes
 * it goes on to k + 1, or has made the sequence; at a vertex where the
 * sequence has no step k, it stays along it while it keeps to its link).
 */
export declare function onward(along: number[][], steps: number[][] | undefined, link: number, out: number): {
    along: number[][];
    added: number[];
} | null;
/** What the transitions rules need of the files searched. */
export interface TransitionFiles {
    network: GraphParams;
    /** The hierarchy searched through, if any. */
    hierarchy?: HierarchyParams;
    /** A vertex's keys at every level by one of them, where its cell is read. */
    keysOf: (key: number) => number[] | null;
}
/** The rules that keep to a file's transitions and `turn-back`, or null when
 * it has neither or the options leave both out. */
export declare function transitionRules(files: TransitionFiles, options?: TransitionOptions): Rules<State> | null;
/** The rules a search keeps to: the file's transitions and `turn-back` as
 * `transitions` says, then the application's; undefined for none. */
export declare function searchRules(files: TransitionFiles, transitions: boolean | TransitionOptions | undefined, rules: Rules<any> | undefined): Rules<any> | undefined;
/** Rules that keep to both: `first`'s, then `then`'s over the cost `first`
 * gave the step. A state is the two, and its id theirs. */
export declare function bothRules<A, B>(first: Rules<A>, then: Rules<B>): Rules<{
    a: A;
    b: B;
    id?: string;
}>;
export {};
