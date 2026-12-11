// Writes a graph-ch file (PROFILES.md): contraction hierarchies over the
// first levels of a graph-cells network, bound to that network's file.
import { geohash } from "../query.js";
import { MokujiBuilder, encodeMetadata, writeParams } from "../writer.js";
import { HIERARCHY_PROFILE, RoutingError } from "./profile.js";
import { boundNetwork, layout } from "./write.js";
/** Records an unpack document holds before the next is begun; a vertex's are
 * never split. A path reads a few of them in each cell it crosses. */
const UNPACK_RECORDS = 256;
/** How far a witness search goes before it gives up and the shortcut is kept,
 * which is never wrong, only larger. */
const WITNESS_SETTLED = 500;
/** A binary heap of [priority, value], least first. */
class Heap {
    items = [];
    get size() {
        return this.items.length;
    }
    peek() {
        return this.items[0];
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
/** A hierarchy over the network `input` describes, bound to `network`, the
 * graph-cells file `writeGraph` wrote from the same input. */
export async function writeHierarchy(input, network, options = {}) {
    const levels = options.levels ?? 1;
    const precision = options.precision ?? 5;
    const refuse = (what) => {
        throw new RoutingError(what);
    };
    if (!Number.isInteger(levels) || levels < 1 || levels > input.precisions.length)
        refuse(`levels is 1 to the network's ${input.precisions.length}`);
    if (!Number.isInteger(precision) || precision < 1 || precision > 12)
        refuse("precision is 1 to 12");
    if (options.core !== undefined && !(Number.isInteger(options.core) && options.core >= 0))
        refuse(`core is a count of vertices: ${options.core}`);
    if (input.coarse && input.coarse.precisions.some((c, level) => c !== input.precisions[level]))
        refuse("a hierarchy over a network with coarse cells is not supported");
    const { at, levelsOf, key, linked, edgePlace, vertexExtra } = layout(input);
    // The file given has to be the one this input writes, cell for cell: its
    // keys, points and costs are the ones the hierarchy is built over.
    const { source } = await boundNetwork(input, network);
    // Over a network with transitions or turn-back, each edge says how it
    // starts and ends (`ends`), and no vertex a rule is about is contracted
    // (PROFILES.md, graph-ch, "Transitions").
    const ruled = linked || !!input.turnBack;
    const turnBack = input.turnBack;
    const mayTurnBack = (v) => !turnBack || (vertexExtra[v][turnBack.place - 2] & turnBack.mask) !== 0;
    // The hierarchy's vertices, those of the upper levels, by their place in
    // `input.points`; each named by its key at the first upper level it is at.
    const upper = (v) => [...levelsOf[v]].filter((l) => l < levels).sort((a, b) => a - b);
    const vertices = input.points.map((_, v) => v).filter((v) => upper(v).length > 0);
    const index = new Map(vertices.map((v, i) => [v, i]));
    const n = vertices.length;
    const name = (i) => key(upper(vertices[i])[0], vertices[i]);
    // Edges, original and shortcut, by id.
    const from = [];
    const to = [];
    const cost = [];
    const child1 = []; // -1 for an original edge
    const child2 = [];
    const middle = [];
    const level = []; // an original edge's network level
    const original = []; // its place in input.edges
    // How it starts and ends: the links it leaves and arrives by, the vertex
    // after its start and the one before its end.
    const first = [];
    const last = [];
    const after = [];
    const before = [];
    const out = Array.from({ length: n }, () => []);
    const into = Array.from({ length: n }, () => []);
    const add = (a, b, c, c1, c2, mid, lvl, orig, ends) => {
        const id = from.length;
        from.push(a);
        to.push(b);
        cost.push(c);
        child1.push(c1);
        child2.push(c2);
        middle.push(mid);
        level.push(lvl);
        original.push(orig);
        first.push(ends[0]);
        last.push(ends[1]);
        after.push(ends[2]);
        before.push(ends[3]);
        out[a].push(id);
        into[b].push(id);
        return id;
    };
    input.edges.forEach((e, j) => {
        // A loop is never on a cheapest path, but with turn-back may be how a
        // route turns round.
        if (e.level >= levels || (e.from === e.to && !ruled))
            return;
        const w = options.weigh ? options.weigh(e, j) : e.cost;
        if (w === null)
            return;
        if (!(Number.isSafeInteger(w) && w >= e.cost))
            refuse(`edge ${j} weighed ${w}, not an integer no less than its cost ${e.cost}`);
        const a = index.get(e.from), b = index.get(e.to);
        add(a, b, w, -1, -1, -1, e.level, j, [e.link ?? 0, e.link ?? 0, b, a]);
    });
    // The vertices no shortcut may pass: those a transition or a step of a
    // sequence is at, and every end of an edge of a link a route is along
    // between two steps, so that a shortcut never stands for a move a rule
    // is about.
    const pinned = new Uint8Array(n);
    const pin = (v) => {
        const i = index.get(v);
        if (i !== undefined)
            pinned[i] = 1;
    };
    for (const t of input.transitions ?? [])
        pin(t.at);
    const between = new Set();
    for (const q of input.sequences ?? []) {
        q.steps.forEach((t, k) => {
            pin(t.at);
            // A route stays along a sequence only on a link other than 0.
            if (k < q.steps.length - 1 && t.to !== 0)
                between.add(t.to);
        });
    }
    for (const e of input.edges) {
        if (between.has(e.link ?? 0)) {
            pin(e.from);
            pin(e.to);
        }
        // A loop is how a route may turn round where it may not turn back: a
        // shortcut through its vertex would not have it.
        if (turnBack && e.from === e.to)
            pin(e.from);
    }
    const contracted = new Uint8Array(n);
    const rank = new Float64Array(n).fill(Infinity);
    // The cheapest cost from `a` to each of `targets` without passing `skip`,
    // as far as `limit`, over the vertices not yet contracted.
    const witness = (a, skip, limit, targets) => {
        const dist = new Map([[a, 0]]);
        const heap = new Heap();
        heap.push([0, a]);
        let settled = 0;
        let left = targets.size;
        const done = new Set();
        while (heap.size && left > 0 && settled < WITNESS_SETTLED) {
            const [d, v] = heap.pop();
            if (done.has(v) || d > dist.get(v))
                continue;
            if (d > limit)
                break;
            done.add(v);
            settled++;
            if (targets.has(v))
                left--;
            for (const id of out[v]) {
                const w = to[id];
                if (w === skip || contracted[w])
                    continue;
                const nd = d + cost[id];
                if (nd < (dist.get(w) ?? Infinity)) {
                    dist.set(w, nd);
                    heap.push([nd, w]);
                }
            }
        }
        return dist;
    };
    // Over a network with rules, whether a path from e1's start to e2's end,
    // not through `v`, costs no more than e1 then e2 and is as good a way in
    // every rule's eyes: it passes no vertex a rule is about, turns back
    // nowhere it may not, and at an end where it matters leaves or arrives as
    // the shortcut would: by the same link where a rule is about the end, and
    // by the same vertex where a route may not turn back there. Searched over
    // edges, so that turning back is seen; a witness missed only keeps a
    // shortcut.
    const witnessed = (e1, e2, v) => {
        const a = from[e1], b = to[e2];
        const limit = cost[e1] + cost[e2];
        const linkAt = (x) => pinned[x] === 1;
        const wayAt = (x) => !!turnBack && !mayTurnBack(vertices[x]);
        const best = new Map();
        const heap = new Heap();
        for (const id of out[a]) {
            if (to[id] === v || contracted[to[id]])
                continue;
            if ((linkAt(a) && first[id] !== first[e1]) || (wayAt(a) && after[id] !== after[e1]))
                continue;
            best.set(id, cost[id]);
            heap.push([cost[id], id]);
        }
        let settled = 0;
        while (heap.size && settled < WITNESS_SETTLED) {
            const [d, id] = heap.pop();
            if (d > best.get(id))
                continue;
            if (d > limit)
                break;
            settled++;
            const w = to[id];
            if (w === b && (!linkAt(b) || last[id] === last[e2]) && (!wayAt(b) || before[id] === before[e2]))
                return true;
            if (pinned[w])
                continue;
            for (const next of out[w]) {
                const x = to[next];
                if (x === v || contracted[x])
                    continue;
                if (after[next] === before[id] && !mayTurnBack(vertices[w]))
                    continue;
                const nd = d + cost[next];
                if (nd < (best.get(next) ?? Infinity)) {
                    best.set(next, nd);
                    heap.push([nd, next]);
                }
            }
        }
        return false;
    };
    // The shortcuts contracting `v` needs: for each pair of neighbours, the
    // cheapest way through `v`, where no other way is as cheap; over a network
    // with rules, every pair of edges through it that a route may take, where
    // no witness is as good.
    const needed = (v) => {
        if (ruled) {
            const ins = into[v].filter((id) => !contracted[from[id]] && from[id] !== v);
            const outs = out[v].filter((id) => !contracted[to[id]] && to[id] !== v);
            const shortcuts = [];
            for (const e1 of ins) {
                for (const e2 of outs) {
                    // Back the way it came, where it may not turn back, is no route.
                    if (after[e2] === before[e1] && !mayTurnBack(vertices[v]))
                        continue;
                    if (!witnessed(e1, e2, v))
                        shortcuts.push([e1, e2]);
                }
            }
            return { shortcuts, edges: ins.length + outs.length };
        }
        const ins = new Map(); // neighbour → cheapest edge into v
        for (const id of into[v]) {
            const a = from[id];
            if (contracted[a] || a === v)
                continue;
            if (!ins.has(a) || cost[id] < cost[ins.get(a)])
                ins.set(a, id);
        }
        const outs = new Map();
        for (const id of out[v]) {
            const b = to[id];
            if (contracted[b] || b === v)
                continue;
            if (!outs.has(b) || cost[id] < cost[outs.get(b)])
                outs.set(b, id);
        }
        const shortcuts = [];
        for (const [a, e1] of ins) {
            const targets = new Set([...outs.keys()].filter((b) => b !== a));
            if (!targets.size)
                continue;
            let most = 0;
            for (const b of targets)
                most = Math.max(most, cost[e1] + cost[outs.get(b)]);
            const dist = witness(a, v, most, targets);
            for (const b of targets) {
                const e2 = outs.get(b);
                if ((dist.get(b) ?? Infinity) > cost[e1] + cost[e2])
                    shortcuts.push([e1, e2]);
            }
        }
        return { shortcuts, edges: ins.size + outs.size };
    };
    const gone = new Uint32Array(n); // neighbours contracted, to spread contraction out
    const priority = (v) => {
        const { shortcuts, edges } = needed(v);
        return shortcuts.length - edges + gone[v];
    };
    const coreSize = Math.min(options.core ?? 2000, n);
    const heap = new Heap();
    // A vertex a rule is about is never contracted: it is in the core.
    for (let v = 0; v < n; v++)
        if (!pinned[v])
            heap.push([priority(v), v]);
    let order = 0;
    while (n - order > coreSize && heap.size) {
        const [, v] = heap.pop();
        if (contracted[v])
            continue;
        // Lazily: a priority grown since it was pushed goes back.
        const p = priority(v);
        const next = heap.peek();
        if (next && p > next[0]) {
            heap.push([p, v]);
            continue;
        }
        for (const [e1, e2] of needed(v).shortcuts)
            add(from[e1], to[e2], cost[e1] + cost[e2], e1, e2, v, -1, -1, [first[e1], last[e2], after[e1], before[e2]]);
        contracted[v] = 1;
        rank[v] = order++;
        for (const id of [...out[v], ...into[v]]) {
            const w = from[id] === v ? to[id] : from[id];
            if (!contracted[w])
                gone[w]++;
        }
    }
    const core = new Uint8Array(n);
    for (let v = 0; v < n; v++)
        if (!contracted[v])
            core[v] = 1;
    // Documents: a cell for each geohash of the vertices outside the core,
    // and the core, last of them.
    const termOf = (v) => (core[v] ? "top" : `c${geohash(at(vertices[v])[1], at(vertices[v])[0], precision)}`);
    const cellTerms = [...new Set(vertices.map((_, v) => termOf(v)))].sort();
    if (cellTerms[cellTerms.length - 1] !== "top")
        cellTerms.push("top");
    const docOfTerm = new Map(cellTerms.map((t, d) => [t, d]));
    const members = cellTerms.map(() => []);
    for (let v = 0; v < n; v++)
        members[docOfTerm.get(termOf(v))].push(v);
    const docOf = (v) => docOfTerm.get(termOf(v));
    const placeOf = new Int32Array(n);
    for (const vs of members)
        vs.forEach((v, i) => (placeOf[v] = i));
    // Each edge, kept with its owner (PROFILES.md, graph-ch).
    const owned = Array.from({ length: n }, () => []);
    const kind = new Uint8Array(from.length);
    for (let id = 0; id < from.length; id++) {
        const a = from[id];
        const b = to[id];
        if (core[a] && core[b])
            kind[id] = 2;
        else
            kind[id] = rank[b] > rank[a] ? 0 : 1;
        owned[kind[id] === 1 ? b : a].push(id);
    }
    // Unpack documents, each cell's owners in turn, cut after UNPACK_RECORDS.
    const unpackStart = cellTerms.length;
    const unpackOf = new Int32Array(n).fill(-1);
    const groups = [];
    const firstUnpack = [];
    for (const vs of members) {
        firstUnpack.push(unpackStart + groups.length);
        let group = [];
        let count = 0;
        for (const v of vs) {
            if (!owned[v].length)
                continue;
            group.push(v);
            unpackOf[v] = unpackStart + groups.length;
            count += owned[v].length;
            if (count >= UNPACK_RECORDS) {
                groups.push(group);
                group = [];
                count = 0;
            }
        }
        if (group.length)
            groups.push(group);
    }
    const builder = new MokujiBuilder({ docsPerPayloadBlock: 1 });
    members.forEach((vs, d) => {
        const w = firstUnpack[d];
        const k = [];
        const p = [];
        const e = [];
        const u = [];
        const t = [];
        const q = [];
        vs.forEach((v, i) => {
            const point = vertices[v];
            k.push(name(v));
            const [lon, lat] = at(point);
            p.push(Math.round(lon * 1e6), Math.round(lat * 1e6), unpackOf[v] < 0 ? 0 : unpackOf[v] - w);
            // Whether a route may turn back here: turn-back over p, [3, 1].
            if (turnBack)
                p.push(mayTurnBack(point) ? 1 : 0);
            for (const id of owned[v]) {
                const other = kind[id] === 1 ? from[id] : to[id];
                e.push(i, kind[id], name(other), cost[id], id, docOf(other));
                if (ruled)
                    e.push(first[id], last[id], name(after[id]), name(before[id]));
            }
            const firstLevel = upper(point)[0];
            for (const l of [...levelsOf[point]].sort((a, b) => a - b))
                if (l !== firstLevel)
                    u.push(i, key(l, point));
            // A core vertex's transitions and steps, as the network's cells have them.
            if (pinned[v]) {
                for (const x of input.transitions ?? [])
                    if (x.at === point)
                        t.push(i, x.from, x.to, x.cost);
                for (const x of input.sequences ?? []) {
                    x.steps.forEach((s, j) => {
                        if (s.at === point)
                            q.push(i, x.id, j, s.from, s.to, j === x.steps.length - 1 ? x.cost : -2);
                    });
                }
            }
        });
        const id = builder.addDocument(JSON.stringify({ k, p, w, e, u, ...(t.length ? { t } : {}), ...(q.length ? { q } : {}) }));
        if (id !== d)
            throw new Error(`document ${id} written as ${d}`);
        builder.addPosting(cellTerms[d], d);
    });
    for (const group of groups) {
        const s = [];
        const o = [];
        for (const v of group) {
            for (const id of owned[v]) {
                if (child1[id] >= 0)
                    s.push(id, child1[id], child2[id], unpackOf[middle[id]]);
                else {
                    const edge = input.edges[original[id]];
                    const [lon, lat] = at(edge.to);
                    // Its numbers after the profile's three, as the network has them,
                    // then its place among its start cell's edges (places), last.
                    o.push(id, level[id], key(level[id], edge.from), key(level[id], edge.to), Math.round(lon * 1e6), Math.round(lat * 1e6), edge.cost, ...(linked ? [edge.link ?? 0] : []), ...(edge.extra ?? []), edgePlace[original[id]]);
                }
            }
        }
        builder.addDocument(JSON.stringify({ s, o }));
    }
    const metadata = options.metadata ?? {};
    return builder.finish(encodeMetadata({
        ...metadata,
        sources: [source, ...(metadata.sources ?? [])],
        generatorParams: { ...writeParams({ docsPerPayloadBlock: 1 }), ...(metadata.generatorParams ?? {}) },
        tokenizerId: "identity",
        profile: {
            id: HIERARCHY_PROFILE,
            params: {
                levels,
                precision,
                "unpack-start": unpackStart,
                "vertex-width": turnBack ? 4 : 3,
                "edge-width": ruled ? 10 : 6,
                "original-width": 8 + (linked ? 1 : 0) + (input.edges[0]?.extra?.length ?? 0),
                places: 1,
                ...(ruled ? { ends: 1 } : {}),
                ...(turnBack ? { "turn-back": [3, 1] } : {}),
                ...(options.weigh ? { costs: "weighed" } : {}),
            },
        },
    }));
}
