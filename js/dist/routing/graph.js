// A search over a graph-cells file (PROFILES.md): the ends found by looking
// up the cells around them, every other cell read by document ID as an edge
// reaches it, so that a route reads the part of the network it spreads over.
import { MokujiIndex } from "../mokuji.js";
import { cellsAround } from "../query.js";
import { RoutingError, metres, paramsOf } from "./profile.js";
/** A binary heap of [priority, …], least first. @internal */
export class Heap {
    items = [];
    get size() {
        return this.items.length;
    }
    push(item) {
        const a = this.items;
        a.push(item);
        let i = a.length - 1;
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (a[parent][0] <= item[0])
                break;
            a[i] = a[parent];
            i = parent;
        }
        a[i] = item;
    }
    pop() {
        const a = this.items;
        const top = a[0];
        const last = a.pop();
        if (a.length) {
            let i = 0;
            for (;;) {
                const l = 2 * i + 1;
                if (l >= a.length)
                    break;
                const r = l + 1;
                const c = r < a.length && a[r][0] < a[l][0] ? r : l;
                if (a[c][0] >= last[0])
                    break;
                a[i] = a[c];
                i = c;
            }
            a[i] = last;
        }
        return top;
    }
}
const isInts = (value) => Array.isArray(value) && value.every((x) => Number.isSafeInteger(x));
/** A road network in a graph-cells file, and the cells of it read so far. */
export class RoutingGraph {
    index;
    params;
    /** Keys a cell: a key is doc × unit + the vertex's place. @internal */
    unit;
    /** The cells read so far, by document. @internal */
    cells = new Map();
    /** Rounds of payload reads so far. */
    rounds = 0;
    /** Opens a graph-cells file. The dictionary is held, so that looking up the
     * cells around an end reads nothing more. */
    static async open(source, options = {}) {
        return new RoutingGraph(await MokujiIndex.open(source, { residentDictionary: true, ...options }));
    }
    /** A graph over a file already open; a RoutingError if it does not follow
     * graph-cells or its parameters are not usable. */
    constructor(index) {
        this.params = paramsOf(index);
        this.index = index;
        this.unit = 2 ** this.params.localBits;
    }
    /** The level a document's cell is at. */
    levelOf(doc) {
        const starts = this.params.levelStarts;
        let level = 0;
        while (level + 1 < starts.length && doc >= starts[level + 1])
            level++;
        return level;
    }
    /** The point of a vertex in a cell already read. */
    point(key) {
        const cell = this.cells.get(Math.floor(key / this.unit));
        const i = (key % this.unit) * this.params.vertexWidth;
        return [cell.n[i] / 1e6, cell.n[i + 1] / 1e6];
    }
    /** The documents of the cells of a level around a point (3 × 3), those the
     * file has. */
    async cellsAround([lon, lat], level) {
        const terms = cellsAround(lat, lon, this.params.precisions[level]).map((g) => `${level}${g}`);
        // A writer may store a cell's postings rather than imply them (SPEC.md
        // §5.3.4), so they are read as postings, in one read where any are stored.
        const found = (await this.index.exactMany(terms)).filter((e) => e !== null);
        found.sort((x, y) => x.postingsOffset - y.postingsOffset);
        const postings = await this.index.postingsSpan(found);
        return [...new Set(postings.flatMap((p) => p.docs))];
    }
    /** Reads the cells not yet read among `docs`, and those among `extra`
     * with them, in one round. */
    async load(docs, extra = []) {
        const missing = (ds) => ds.filter((d) => !this.cells.has(d));
        if (!missing(docs).length)
            return;
        const want = [...new Set([...missing(docs), ...missing(extra)])];
        for (const d of want)
            if (d >= this.index.numDocs)
                throw new RoutingError(`document ${d} is past the file's last`);
        this.rounds++;
        const texts = await this.index.payloadSpan(want);
        want.forEach((d, i) => this.cells.set(d, this.parse(d, texts[i])));
    }
    parse(doc, text) {
        const { vertexWidth, edgeWidth } = this.params;
        const refuse = (what) => {
            throw new RoutingError(`cell ${doc}'s payload is not graph-cells: ${what}`);
        };
        let value;
        try {
            value = JSON.parse(text);
        }
        catch {
            refuse("not JSON");
        }
        if (value === null || typeof value !== "object" || Array.isArray(value))
            refuse("not an object");
        const { n, e, u, r } = value;
        if (!isInts(n) || n.length % vertexWidth)
            refuse("n");
        if (!isInts(e) || e.length % edgeWidth)
            refuse("e");
        if (!isInts(u) || u.length % 2)
            refuse("u");
        if (!isInts(r))
            refuse("r");
        const vertices = n.length / vertexWidth;
        const level = this.levelOf(doc);
        // A key's document is in the file, and at the level the key has to be at.
        const docOf = (key) => {
            const d = Math.floor(key / this.unit);
            return key >= 0 && d < this.index.numDocs ? d : -1;
        };
        const out = new Map();
        for (let j = 0; j < e.length; j += edgeWidth) {
            const from = e[j];
            const to = docOf(e[j + 1]);
            if (from < 0 || from >= vertices || to < 0 || this.levelOf(to) !== level || e[j + 2] < 0)
                refuse("e");
            (out.get(from) ?? out.set(from, []).get(from)).push(j);
        }
        const up = new Map();
        for (let j = 0; j < u.length; j += 2) {
            const at = u[j];
            const other = docOf(u[j + 1]);
            if (at < 0 || at >= vertices || other < 0 || this.levelOf(other) === level)
                refuse("u");
            (up.get(at) ?? up.set(at, []).get(at)).push(u[j + 1]);
        }
        if (r.some((d) => d < 0 || d >= this.index.numDocs || this.levelOf(d) !== level))
            refuse("r");
        return { level, n: n, e: e, out, up, r: r, payload: value };
    }
    /** A vertex of a cell read, for the application's rules. @internal */
    vertex(key) {
        const cell = this.cells.get(Math.floor(key / this.unit));
        const place = key % this.unit;
        const w = this.params.vertexWidth;
        return {
            source: "network",
            key,
            keys: [key, ...(cell.up.get(place) ?? [])],
            level: cell.level,
            point: this.point(key),
            numbers: cell.n.slice(place * w, (place + 1) * w),
            payload: cell.payload,
            place,
        };
    }
    /** The vertex of the cells read among `docs` nearest a point, and how far
     * it is; with `to`, the nearest of those it takes. */
    nearest(p, docs, to) {
        const w = this.params.vertexWidth;
        let best = null;
        for (const d of docs) {
            const n = this.cells.get(d).n;
            for (let i = 0; i < n.length; i += w) {
                const m = metres(p, [n[i] / 1e6, n[i + 1] / 1e6]);
                if (best && m >= best.m)
                    continue;
                const key = d * this.unit + i / w;
                if (!to || to(this.vertex(key)))
                    best = { key, m };
            }
        }
        return best;
    }
    /** Checks the ends and the options both searches take. @internal */
    check(from, to, options) {
        const levels = this.params.precisions.length;
        const { radius = [], snapLevels = [], maxCells = Infinity } = options;
        for (const level of snapLevels) {
            if (!Number.isInteger(level) || level < 0 || level >= levels) {
                throw new RangeError(`snapLevels has ${level}: the file has levels 0 to ${levels - 1}`);
            }
        }
        for (const p of [from, to]) {
            if (!(Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90))
                throw new RangeError(`not a point on the earth: ${p}`);
        }
        if (!radius.every((r) => r >= 0))
            throw new RangeError(`radius is metres, none negative: ${radius}`);
        if (!(maxCells >= 0))
            throw new RangeError(`maxCells is a count: ${maxCells}`);
    }
    /** Checks the options both searches take, and snaps each end to the
     * nearest vertex of the cells around it; null if there is none. @internal */
    async snap(from, to, options) {
        this.check(from, to, options);
        const { snapLevels = this.params.precisions.map((_, level) => level) } = options;
        const aroundAll = async (p) => [...new Set((await Promise.all(snapLevels.map((level) => this.cellsAround(p, level)))).flat())];
        const [around, aroundTo] = await Promise.all([aroundAll(from), aroundAll(to)]);
        await this.load([...around, ...aroundTo]);
        const a = this.nearest(from, around, options.snapTo);
        const b = this.nearest(to, aroundTo, options.snapTo);
        return a && b ? [a, b] : null;
    }
    /** The cheapest route between two points, each snapped to the nearest
     * vertex of the cells around it. */
    async route(from, to, options = {}) {
        const { radius = [], maxCells = Infinity, prefetch = true } = options;
        const tally = () => ({ cellsRead: this.cells.size, rounds: this.rounds });
        const snapped = await this.snap(from, to, options);
        if (!snapped)
            return { found: false, reason: "no vertex near an end", ...tally() };
        const [a, b] = snapped;
        const before = this.cells.size;
        const goal = this.point(b.key);
        const perMetre = (this.params.costPerKm ?? 0) / 1000;
        const bound = (p) => metres(p, goal) * perMetre;
        // Measured from the vertices the ends were snapped to, so that an end
        // further than a radius from its road still starts on it.
        const ends = [this.point(a.key), goal];
        const near = (p, level) => {
            const r = level === 0 ? Infinity : (radius[level] ?? Infinity);
            return r === Infinity || Math.min(metres(p, ends[0]), metres(p, ends[1])) <= r;
        };
        // The goal is reached at any of its keys.
        const goalCell = this.cells.get(Math.floor(b.key / this.unit));
        const goalKeys = new Set([b.key, ...(goalCell.up.get(b.key % this.unit) ?? [])]);
        // A state is a key, or with rules a key and the application's state, by
        // an id: the key itself without rules, so that they cost nothing then.
        const rules = options.rules;
        const statesById = new Map();
        const idOf = (key, state) => {
            if (!rules)
                return key;
            const id = `${key}|${rules.id(state)}`;
            if (!statesById.has(id))
                statesById.set(id, { key, state });
            return id;
        };
        const keyOf = (id) => (rules ? statesById.get(id).key : id);
        const stateOf = (id) => (rules ? statesById.get(id).state : undefined);
        const start = idOf(a.key, rules?.start(this.vertex(a.key)));
        const best = new Map([[start, 0]]);
        // The state before each, and the edge taken to it: its cell's document
        // and where it is in `e` (-1 for a change of level), told as a RouteEdge
        // only for the route found.
        const prev = new Map();
        const heap = new Heap();
        heap.push([bound(this.point(a.key)), 0, start]);
        let found = null;
        let reason = "not connected";
        while (heap.size) {
            const [, g, id] = heap.pop();
            if (g > best.get(id))
                continue;
            const key = keyOf(id);
            if (goalKeys.has(key)) {
                found = id;
                break;
            }
            const cell = this.cells.get(Math.floor(key / this.unit));
            const i = key % this.unit;
            const p = this.point(key);
            // Down to a finer level only where that level is followed; the level is
            // the key's document's, known without reading its cell.
            const moves = (cell.up.get(i) ?? [])
                .filter((next) => {
                const level = this.levelOf(Math.floor(next / this.unit));
                return level < cell.level || near(p, level);
            })
                .map((next) => ({ next, cost: 0, kind: "level", index: -1 }));
            if (near(p, cell.level)) {
                for (const j of cell.out.get(i) ?? [])
                    moves.push({ next: cell.e[j + 1], cost: cell.e[j + 2], kind: "edge", index: j });
            }
            // Each move as a state, past the application's rules.
            const ew = this.params.edgeWidth;
            let from;
            const steps = [];
            for (const m of moves) {
                let cost = m.cost;
                let state;
                if (rules) {
                    from ??= this.vertex(key);
                    const numbers = m.index < 0 ? [] : cell.e.slice(m.index, m.index + ew);
                    const r = rules.step(stateOf(id), { from, to: m.next, kind: m.kind, cost, numbers, index: m.index, cell: cell.payload });
                    if (!r)
                        continue;
                    if (r.cost !== undefined) {
                        if (!(r.cost >= cost))
                            throw new RangeError(`a rule made a step cost ${r.cost}, less than its ${cost}`);
                        cost = r.cost;
                    }
                    state = r.state;
                }
                const nid = rules ? `${m.next}|${rules.id(state)}` : m.next;
                if (g + cost >= (best.get(nid) ?? Infinity))
                    continue;
                if (rules && !statesById.has(nid))
                    statesById.set(nid, { key: m.next, state });
                steps.push({ next: m.next, cost, nid, index: m.index });
            }
            if (!steps.length)
                continue;
            await this.load(steps.map((m) => Math.floor(m.next / this.unit)), prefetch ? cell.r : []);
            if (this.cells.size - before > maxCells) {
                reason = `gave up after ${maxCells} cells`;
                break;
            }
            for (const m of steps) {
                const ng = g + m.cost;
                if (ng >= (best.get(m.nid) ?? Infinity))
                    continue;
                const nextCell = this.cells.get(Math.floor(m.next / this.unit));
                if (!nextCell || (m.next % this.unit) * this.params.vertexWidth >= nextCell.n.length) {
                    throw new RoutingError(`key ${m.next} names no vertex`);
                }
                const q = this.point(m.next);
                best.set(m.nid, ng);
                prev.set(m.nid, { id, doc: Math.floor(key / this.unit), index: m.index });
                heap.push([ng + bound(q), ng, m.nid]);
            }
        }
        if (found === null)
            return { found: false, reason, snapped: [a.m, b.m], ...tally() };
        const ids = [found];
        for (let x = found; prev.has(x);) {
            x = prev.get(x).id;
            ids.push(x);
        }
        ids.reverse();
        // `keys` and `line` list a vertex once where the route stays at it (as
        // with rules, round a loop in another state); `edges` lists every edge.
        const keys = [];
        const edges = [];
        const line = [];
        for (const x of ids) {
            const k = keyOf(x);
            const step = prev.get(x);
            if (step && step.index >= 0) {
                const c = this.cells.get(step.doc);
                const w = this.params.edgeWidth;
                edges.push({ from: step.doc * this.unit + c.e[step.index], to: k, level: c.level, extra: c.e.slice(step.index + 3, step.index + w) });
            }
            if (keys[keys.length - 1] !== k)
                keys.push(k);
            const pt = this.point(k);
            const last = line[line.length - 1];
            if (!last || last[0] !== pt[0] || last[1] !== pt[1])
                line.push(pt);
        }
        return { found: true, cost: best.get(found), keys, line, edges, snapped: [a.m, b.m], ...tally() };
    }
}
