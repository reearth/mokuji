import type { MokujiIndex } from "../mokuji.js";
/** A map from keys (integers from 0 to 2^53, -1 marking an empty slot) to
 * non-negative integers, by open addressing over typed arrays. */
export declare class KeyMap {
    private keys;
    private values;
    private used;
    private mask;
    /** 32 less the bits of a slot: a slot is the hash's top bits, the best mixed. */
    private shift;
    constructor(capacity?: number);
    private slot;
    /** The value of `key`, or -1. */
    get(key: number): number;
    set(key: number, value: number): void;
    private grow;
}
/** The states a search has met: each a key (or a hierarchy's name) and,
 * with rules, the application's state and its id; with the least cost it
 * has been reached at, and the step that reached it. */
export declare class States {
    private readonly withRules;
    size: number;
    private capacity;
    key: Float64Array<ArrayBuffer>;
    /** The least cost it has been reached at; Infinity until it is. */
    best: Float64Array<ArrayBuffer>;
    /** The state the step came from; -1 for none. */
    prev: Int32Array<ArrayBuffer>;
    /** For a step by an edge of the network: its cell's document and where it
     * is in `e`; -1 otherwise. */
    prevDoc: Int32Array<ArrayBuffer>;
    prevIndex: Int32Array<ArrayBuffer>;
    /** For a step by a hierarchy's edge: its id and unpack document; -1 otherwise. */
    takenId: Float64Array<ArrayBuffer>;
    takenUnpack: Int32Array<ArrayBuffer>;
    private next;
    private first;
    /** With rules: each state's application state and id. */
    private appState;
    private appId;
    constructor(withRules: boolean);
    /** The state of `key` (and with rules, of id `id`), or -1 if none has been met.
     * Ids are the same as their strings are, as when the search keyed states
     * by `${key}|${id}`: 1 and "1" are one state, and NaN is one. */
    find(key: number, id?: string | number): number;
    /** The state of `key` (and with rules, of `state`, whose id is `id`), made if none has been met. */
    make(key: number, state?: unknown, id?: string | number): number;
    /** A state for `key` (and `state`, of id `id`), which `find` has just not found. */
    add(key: number, state?: unknown, id?: string | number): number;
    /** The application's state of a state. */
    state(s: number): unknown;
    private grow;
}
/** A queue of states, least priority first, over typed arrays: each entry a
 * priority, the cost it was pushed at, and its state. */
export declare class StateHeap {
    size: number;
    private f;
    private g;
    private s;
    push(f: number, g: number, s: number): void;
    /** The cost of the entry `pop` last removed. */
    popped: number;
    /** The least entry's state, removed; its cost is `popped` then. No pair
     * is made for it: a search pops hundreds of thousands. */
    pop(): number;
}
/** Lists of numbers by place, 0 to `count` − 1, in two typed arrays: where
 * each place's list starts, and the lists end to end. A cell's edges by the
 * vertex they leave, or a vertex's keys at other levels, without a Map and an
 * array a vertex. `get` gives a view, empty where a place has none. */
export declare class Lists {
    private readonly first;
    private readonly items;
    private constructor();
    /** The lists of `pairs`, each a place (an integer from 0 to `count` − 1) and a
     * number, kept in the order they come in. */
    static of(count: number, pairs: number, placeOf: (i: number) => number, valueOf: (i: number) => number): Lists;
    get(place: number): Float64Array;
    /** Where a place's list starts and ends, for a loop over `at` without the
     * view `get` makes, which a search would make for each state it expands. */
    start(place: number): number;
    end(place: number): number;
    at(x: number): number;
}
/** `a`'s numbers from `start` to `end`, as an array: by a loop, which is
 * several times as quick as Array.from over a view, and a search makes one
 * for each step a rule is asked about. */
export declare function numbersOf(a: Float64Array, start: number, end: number): number[];
/** The documents of terms, each term's looked up once and kept: a search
 * looks up the cells around its ends, and an application's next search
 * around the same places looks up the same terms. */
export declare class TermDocs {
    private readonly index;
    /** A term's documents, and its entry's postings offset (Infinity for a term not in the file). */
    private readonly known;
    constructor(index: MokujiIndex);
    of(terms: string[]): Promise<number[]>;
}
