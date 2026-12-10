// The states a search meets, and its queue of them, in typed arrays: a long
// route meets hundreds of thousands, and as objects in Maps they would take
// tens of MB where a Worker has 128 (Re:Earth Whereabouts measured 60 MB and
// more for one drive). A state is a number; what is kept of it is in arrays
// by that number. Internal.
/** A map from keys (integers from 0 to 2^53, -1 marking an empty slot) to
 * non-negative integers, by open addressing over typed arrays. */
export class KeyMap {
    keys;
    values;
    used = 0;
    mask;
    /** 32 less the bits of a slot: a slot is the hash's top bits, the best mixed. */
    shift;
    constructor(capacity = 1024) {
        let n = 16;
        while (n < capacity * 2)
            n *= 2;
        this.keys = new Float64Array(n).fill(-1);
        this.values = new Int32Array(n);
        this.mask = n - 1;
        this.shift = 32 - Math.log2(n);
    }
    slot(key) {
        const keys = this.keys, mask = this.mask;
        // The low 32 bits and the rest (`>>> 0` and `| 0` are integer
        // operations, cheaper than % and Math.floor on a double), mixed by
        // Fibonacci hashing, so that keys of one cell spread out.
        let i = Math.imul((key >>> 0) ^ Math.imul((key / 4294967296) | 0, 0x85ebca6b), 0x9e3779b1) >>> this.shift;
        for (;;) {
            const k = keys[i];
            if (k === key || k === -1)
                return i;
            i = (i + 1) & mask;
        }
    }
    /** The value of `key`, or -1. */
    get(key) {
        const i = this.slot(key);
        return this.keys[i] === key ? this.values[i] : -1;
    }
    set(key, value) {
        const i = this.slot(key);
        if (this.keys[i] !== key) {
            this.keys[i] = key;
            if (++this.used * 2 > this.keys.length) {
                this.values[i] = value;
                this.grow();
                return;
            }
        }
        this.values[i] = value;
    }
    grow() {
        const keys = this.keys;
        const values = this.values;
        this.keys = new Float64Array(keys.length * 2).fill(-1);
        this.values = new Int32Array(keys.length * 2);
        this.mask = keys.length * 2 - 1;
        this.shift--;
        for (let i = 0; i < keys.length; i++) {
            if (keys[i] === -1)
                continue;
            const j = this.slot(keys[i]);
            this.keys[j] = keys[i];
            this.values[j] = values[i];
        }
    }
}
/** The states a search has met: each a key (or a hierarchy's name) and,
 * with rules, the application's state and its id; with the least cost it
 * has been reached at, and the step that reached it. */
export class States {
    withRules;
    size = 0;
    capacity = 0;
    key = new Float64Array(0);
    /** The least cost it has been reached at; Infinity until it is. */
    best = new Float64Array(0);
    /** The state the step came from; -1 for none. */
    prev = new Int32Array(0);
    /** For a step by an edge of the network: its cell's document and where it
     * is in `e`; -1 otherwise. */
    prevDoc = new Int32Array(0);
    prevIndex = new Int32Array(0);
    /** For a step by a hierarchy's edge: its id and unpack document; -1 otherwise. */
    takenId = new Float64Array(0);
    takenUnpack = new Int32Array(0);
    next = new Int32Array(0);
    first = new KeyMap();
    /** With rules: each state's application state and id. */
    appState = [];
    appId = [];
    constructor(withRules) {
        this.withRules = withRules;
        this.grow(1024);
    }
    /** The state of `key` (and with rules, of id `id`), or -1 if none has been met.
     * Ids are the same as their strings are, as when the search keyed states
     * by `${key}|${id}`: 1 and "1" are one state, and NaN is one. */
    find(key, id) {
        let s = this.first.get(key);
        if (!this.withRules)
            return s;
        const as = String(id);
        while (s >= 0 && this.appId[s] !== as)
            s = this.next[s];
        return s;
    }
    /** The state of `key` (and with rules, of `state`, whose id is `id`), made if none has been met. */
    make(key, state, id) {
        const known = this.find(key, id);
        if (known >= 0)
            return known;
        return this.add(key, state, id);
    }
    /** A state for `key` (and `state`, of id `id`), which `find` has just not found. */
    add(key, state, id) {
        if (this.size === this.capacity)
            this.grow(Math.ceil(this.capacity * 1.5));
        const s = this.size++;
        this.key[s] = key;
        this.best[s] = Infinity;
        this.prev[s] = -1;
        this.prevDoc[s] = -1;
        this.prevIndex[s] = -1;
        this.takenId[s] = -1;
        this.takenUnpack[s] = -1;
        if (this.withRules) {
            this.appState[s] = state;
            this.appId[s] = String(id);
            this.next[s] = this.first.get(key);
        }
        this.first.set(key, s);
        return s;
    }
    /** The application's state of a state. */
    state(s) {
        return this.appState[s];
    }
    grow(n) {
        const more = (a) => {
            const b = new a.constructor(n);
            b.set(a);
            return b;
        };
        this.key = more(this.key);
        this.best = more(this.best);
        this.prev = more(this.prev);
        this.prevDoc = more(this.prevDoc);
        this.prevIndex = more(this.prevIndex);
        this.takenId = more(this.takenId);
        this.takenUnpack = more(this.takenUnpack);
        this.next = more(this.next);
        this.capacity = n;
    }
}
/** A queue of states, least priority first, over typed arrays: each entry a
 * priority, the cost it was pushed at, and its state. */
export class StateHeap {
    size = 0;
    f = new Float64Array(1024);
    g = new Float64Array(1024);
    s = new Int32Array(1024);
    push(f, g, s) {
        if (this.size === this.f.length) {
            const grow = (a) => {
                const b = new a.constructor(a.length * 2);
                b.set(a);
                return b;
            };
            this.f = grow(this.f);
            this.g = grow(this.g);
            this.s = grow(this.s);
        }
        let i = this.size++;
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (this.f[parent] <= f)
                break;
            this.f[i] = this.f[parent];
            this.g[i] = this.g[parent];
            this.s[i] = this.s[parent];
            i = parent;
        }
        this.f[i] = f;
        this.g[i] = g;
        this.s[i] = s;
    }
    /** The cost of the entry `pop` last removed. */
    popped = 0;
    /** The least entry's state, removed; its cost is `popped` then. No pair
     * is made for it: a search pops hundreds of thousands. */
    pop() {
        const top = this.s[0];
        this.popped = this.g[0];
        const n = --this.size;
        if (n > 0) {
            const f = this.f[n];
            const g = this.g[n];
            const s = this.s[n];
            let i = 0;
            for (;;) {
                const l = 2 * i + 1;
                if (l >= n)
                    break;
                const r = l + 1;
                const c = r < n && this.f[r] < this.f[l] ? r : l;
                if (this.f[c] >= f)
                    break;
                this.f[i] = this.f[c];
                this.g[i] = this.g[c];
                this.s[i] = this.s[c];
                i = c;
            }
            this.f[i] = f;
            this.g[i] = g;
            this.s[i] = s;
        }
        return top;
    }
}
/** Lists of numbers by place, 0 to `count` − 1, in two typed arrays: where
 * each place's list starts, and the lists end to end. A cell's edges by the
 * vertex they leave, or a vertex's keys at other levels, without a Map and an
 * array a vertex. `get` gives a view, empty where a place has none. */
export class Lists {
    first;
    items;
    constructor(first, items) {
        this.first = first;
        this.items = items;
    }
    /** The lists of `pairs`, each a place (an integer from 0 to `count` − 1) and a
     * number, kept in the order they come in. */
    static of(count, pairs, placeOf, valueOf) {
        const first = new Int32Array(count + 1);
        for (let i = 0; i < pairs; i++)
            first[placeOf(i) + 1]++;
        for (let i = 0; i < count; i++)
            first[i + 1] += first[i];
        const items = new Float64Array(pairs);
        const at = first.slice(0, count);
        for (let i = 0; i < pairs; i++)
            items[at[placeOf(i)]++] = valueOf(i);
        return new Lists(first, items);
    }
    get(place) {
        // Out of range (or undefined), a place has none, as a Map's absent key had.
        if (!(place >= 0 && place < this.first.length - 1))
            return this.items.subarray(0, 0);
        return this.items.subarray(this.first[place], this.first[place + 1]);
    }
    /** Where a place's list starts and ends, for a loop over `at` without the
     * view `get` makes, which a search would make for each state it expands. */
    start(place) {
        return place >= 0 && place < this.first.length - 1 ? this.first[place] : 0;
    }
    end(place) {
        return place >= 0 && place < this.first.length - 1 ? this.first[place + 1] : 0;
    }
    at(x) {
        return this.items[x];
    }
}
/** `a`'s numbers from `start` to `end`, as an array: by a loop, which is
 * several times as quick as Array.from over a view, and a search makes one
 * for each step a rule is asked about. */
export function numbersOf(a, start, end) {
    const out = new Array(end - start);
    for (let i = start; i < end; i++)
        out[i - start] = a[i];
    return out;
}
/** The documents of terms, each term's looked up once and kept: a search
 * looks up the cells around its ends, and an application's next search
 * around the same places looks up the same terms. */
export class TermDocs {
    index;
    /** A term's documents, and its entry's postings offset (Infinity for a term not in the file). */
    known = new Map();
    constructor(index) {
        this.index = index;
    }
    async of(terms) {
        const want = [...new Set(terms.filter((t) => !this.known.has(t)))];
        if (want.length) {
            const entries = await this.index.exactMany(want);
            // A writer may store a cell's postings rather than imply them (SPEC.md
            // §5.3.4), so they are read as postings, in one read where any are stored.
            const found = want.flatMap((t, i) => (entries[i] ? [{ t, e: entries[i] }] : []));
            found.sort((x, y) => x.e.postingsOffset - y.e.postingsOffset);
            const postings = await this.index.postingsSpan(found.map((x) => x.e));
            for (const t of want)
                this.known.set(t, { offset: Infinity, docs: [] });
            found.forEach((x, i) => this.known.set(x.t, { offset: x.e.postingsOffset, docs: postings[i].docs }));
        }
        // In the order of the entries' postings, the terms' own where they are
        // the same (implied and inline postings), as the lookup gave them: the
        // first of two vertices as near an end is the one an end snaps to.
        const sorted = [...new Set(terms)].map((t) => this.known.get(t)).sort((x, y) => x.offset - y.offset);
        return [...new Set(sorted.flatMap((x) => x.docs))];
    }
}
