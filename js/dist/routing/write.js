// Writes a graph-cells file (PROFILES.md) from vertices and edges.
import { geohash } from "../query.js";
import { MokujiBuilder, encodeMetadata, writeParams } from "../writer.js";
import { MokujiIndex } from "../mokuji.js";
import { PROFILE, RoutingError, metres, paramsOf } from "./profile.js";
import { LINES_PROFILE } from "./lines.js";
const isInt = (x) => typeof x === "number" && Number.isSafeInteger(x);
/** Where a network's vertices go in its graph-cells file: what the writers of
 * the file and of a hierarchy over it both need, so that they agree on every
 * key. Checks the input, and refuses what cannot be written. */
export function layout(input) {
    const { points, edges, precisions, cost } = input;
    const localBits = input.localBits ?? 20;
    const refuse = (what) => {
        throw new RoutingError(what);
    };
    if (precisions.length < 1 || precisions.length > 10 || !precisions.every((p) => isInt(p) && p >= 1 && p <= 12)) {
        refuse("precisions are one to ten geohash lengths, each 1 to 12");
    }
    if (!isInt(localBits) || localBits < 1 || localBits > 32)
        refuse("localBits is 1 to 32");
    const coarsePrecisions = input.coarse?.precisions ?? precisions;
    const most = input.coarse?.most ?? 0;
    if (coarsePrecisions.length !== precisions.length || !coarsePrecisions.every((c, level) => isInt(c) && c >= 1 && c <= precisions[level])) {
        refuse("coarse precisions are one for each level, each 1 to its precision");
    }
    if (!isInt(most) || most < 0)
        refuse(`coarse.most is a count: ${most}`);
    if (cost !== "ds" && cost !== "dm")
        refuse(`cost is ds or dm: ${cost}`);
    // A file with no term cannot be written (mokuji builds none).
    if (!edges.length)
        refuse("a graph of no edges has no cells");
    const vertexExtra = input.vertexExtra ?? points.map(() => []);
    if (vertexExtra.length !== points.length)
        refuse("vertexExtra is not one for each point");
    const vertexWidth = 2 + (vertexExtra[0]?.length ?? 0);
    if (!vertexExtra.every((x) => x.length === vertexWidth - 2 && x.every(isInt)))
        refuse("vertexExtra is not as many integers for every vertex");
    // With links, each edge's link is its fourth number (edge-link 3).
    const linked = edges.some((e) => e.link !== undefined) || !!input.transitions?.length || !!input.sequences?.length;
    const edgeWidth = 3 + (linked ? 1 : 0) + (edges[0]?.extra?.length ?? 0);
    for (const e of edges) {
        if (!isInt(e.from) || !isInt(e.to) || e.from < 0 || e.to < 0 || e.from >= points.length || e.to >= points.length) {
            refuse(`an edge names no vertex: ${e.from} → ${e.to}`);
        }
        if (!isInt(e.cost) || e.cost < 0)
            refuse(`an edge's cost is not a non-negative integer: ${e.cost}`);
        if (!isInt(e.level) || e.level < 0 || e.level >= precisions.length)
            refuse(`an edge's level is not one of the file's: ${e.level}`);
        if ((e.extra?.length ?? 0) !== edgeWidth - 3 - (linked ? 1 : 0) || !(e.extra ?? []).every(isInt))
            refuse("edges do not all have as many integers of extra");
        if (e.link !== undefined && !isInt(e.link))
            refuse(`an edge's link is not an integer: ${e.link}`);
    }
    const vertex = (v) => isInt(v) && v >= 0 && v < points.length;
    const moves = new Set();
    for (const t of input.transitions ?? []) {
        if (!vertex(t.at) || !isInt(t.from) || !isInt(t.to) || !isInt(t.cost) || t.cost < -1)
            refuse(`a transition is not a vertex, two links and a cost of −1 or more: ${JSON.stringify(t)}`);
        const move = `${t.at}:${t.from}:${t.to}`;
        if (moves.has(move))
            refuse(`two transitions name the same move: ${JSON.stringify(t)}`);
        moves.add(move);
    }
    const ids = new Set();
    for (const q of input.sequences ?? []) {
        if (!isInt(q.id) || ids.has(q.id))
            refuse(`a sequence's id is not an integer unique among them: ${q.id}`);
        ids.add(q.id);
        if (!isInt(q.cost) || q.cost < -1 || !q.steps.length)
            refuse(`sequence ${q.id} has no steps, or a cost below −1`);
        for (const t of q.steps)
            if (!vertex(t.at) || !isInt(t.from) || !isInt(t.to))
                refuse(`a step of sequence ${q.id} is not a vertex and two links`);
    }
    if (input.turnBack) {
        const { place, mask } = input.turnBack;
        if (!isInt(place) || place < 2 || place >= vertexWidth || !isInt(mask) || mask <= 0 || mask >= 2 ** 31)
            refuse("turnBack is a place among a vertex's numbers, 2 or more, and a mask of 1 to 2^31 − 1");
        // The number the mask is tested against is of 31 bits too (PROFILES.md).
        if (!vertexExtra.every((x) => x[place - 2] >= 0 && x[place - 2] < 2 ** 31))
            refuse("a vertex's number at turnBack's place is not 0 to 2^31 − 1");
    }
    // Points as written, in millionths of a degree; a vertex's cell is the one
    // its point as written is in, so that the point is in its cell.
    const written = points.map(([lon, lat]) => {
        if (!(Math.abs(lon) <= 180 && Math.abs(lat) <= 90))
            refuse(`a point is not on the earth: ${lon}, ${lat}`);
        return [Math.round(lon * 1e6), Math.round(lat * 1e6)];
    });
    const at = (v) => [written[v][0] / 1e6, written[v][1] / 1e6];
    // The cells, per level, and the documents in term order.
    const levelsOf = points.map(() => new Set());
    for (const e of edges) {
        levelsOf[e.from].add(e.level);
        levelsOf[e.to].add(e.level);
    }
    // A level's vertices in each coarse cell, counted where it has coarse cells.
    const coarseTerm = (v, level) => `${level}${geohash(at(v)[1], at(v)[0], coarsePrecisions[level])}`;
    const inCoarse = new Map();
    points.forEach((_, v) => {
        for (const level of levelsOf[v]) {
            if (coarsePrecisions[level] !== precisions[level])
                inCoarse.set(coarseTerm(v, level), (inCoarse.get(coarseTerm(v, level)) ?? 0) + 1);
        }
    });
    const cellOf = (v, level) => {
        if (coarsePrecisions[level] !== precisions[level] && inCoarse.get(coarseTerm(v, level)) <= most)
            return coarseTerm(v, level);
        return `${level}${geohash(at(v)[1], at(v)[0], precisions[level])}`;
    };
    const members = new Map();
    points.forEach((_, v) => {
        for (const level of [...levelsOf[v]].sort((x, y) => x - y)) {
            const term = cellOf(v, level);
            (members.get(term) ?? members.set(term, []).get(term)).push(v);
        }
    });
    // Terms are ASCII, so their order as strings is their order as bytes.
    const terms = [...members.keys()].sort();
    const docOf = new Map(terms.map((t, d) => [t, d]));
    const unit = 2 ** localBits;
    const placeAt = new Map(); // `${level}:${v}` → place in its cell
    for (const t of terms) {
        const vs = members.get(t);
        if (vs.length > unit)
            refuse(`a cell has ${vs.length} vertices; ${localBits} bits number ${unit}`);
        vs.forEach((v, i) => placeAt.set(`${t[0]}:${v}`, i));
    }
    const key = (level, v) => docOf.get(cellOf(v, level)) * unit + placeAt.get(`${level}:${v}`);
    if ((terms.length - 1) * unit + unit - 1 >= 2 ** 53)
        refuse("keys pass 2^53; fewer local bits would do");
    // The document holding a point's cell of a level's precision, if any: its
    // own, or the coarse cell's.
    const docAt = (lon, lat, level) => docOf.get(`${level}${geohash(lat, lon, precisions[level])}`) ?? docOf.get(`${level}${geohash(lat, lon, coarsePrecisions[level])}`);
    // Each edge's place among the edges of its start's cell, which keep the
    // input's order (writeGraph).
    const edgePlace = new Int32Array(edges.length);
    const counted = new Map();
    edges.forEach((e, j) => {
        const t = cellOf(e.from, e.level);
        const n = counted.get(t) ?? 0;
        edgePlace[j] = n;
        counted.set(t, n + 1);
    });
    return { written, at, levelsOf, members, terms, docOf, docAt, cellOf, placeAt, key, unit, localBits, vertexWidth, edgeWidth, vertexExtra, coarsePrecisions, linked, edgePlace };
}
/** A geohash cell's size in degrees, [longitude, latitude]. */
function sizeOf(precision) {
    const lonBits = Math.ceil((precision * 5) / 2);
    return [360 / 2 ** lonBits, 180 / 2 ** (precision * 5 - lonBits)];
}
/** A geohash cell's bounds, [west, south, east, north]. */
function boundsOf(cell) {
    let x0 = -180, x1 = 180, y0 = -90, y1 = 90, even = true;
    for (const ch of cell) {
        const bits = "0123456789bcdefghjkmnpqrstuvwxyz".indexOf(ch);
        for (let b = 4; b >= 0; b--) {
            const on = (bits >> b) & 1;
            if (even) {
                const mid = (x0 + x1) / 2;
                if (on)
                    x0 = mid;
                else
                    x1 = mid;
            }
            else {
                const mid = (y0 + y1) / 2;
                if (on)
                    y0 = mid;
                else
                    y1 = mid;
            }
            even = !even;
        }
    }
    return [x0, y0, x1, y1];
}
/** The file, with `cost-per-km` the most the edges allow (PROFILES.md): every
 * edge costs at least its ends' distance times it. Left out when an edge
 * between two points costs nothing. Edges keep their order within a cell. */
export async function writeGraph(input) {
    const { edges, precisions, cost } = input;
    const { written, at, levelsOf, members, terms, docAt, cellOf, placeAt, key, localBits, vertexWidth, edgeWidth, vertexExtra, coarsePrecisions, linked } = layout(input);
    // Each vertex's transitions and steps, written in every cell it is in.
    const tOf = new Map();
    for (const t of input.transitions ?? [])
        (tOf.get(t.at) ?? tOf.set(t.at, []).get(t.at)).push(t.from, t.to, t.cost);
    const qOf = new Map();
    for (const q of input.sequences ?? []) {
        q.steps.forEach((t, k) => {
            (qOf.get(t.at) ?? qOf.set(t.at, []).get(t.at)).push(q.id, k, t.from, t.to, k === q.steps.length - 1 ? q.cost : -2);
        });
    }
    // The edges leaving each cell's vertices, at the cell's level.
    const leaving = new Map();
    for (const e of edges) {
        const t = cellOf(e.from, e.level);
        (leaving.get(t) ?? leaving.set(t, []).get(t)).push(e);
    }
    let perKm = Infinity;
    for (const e of edges) {
        const m = metres(at(e.from), at(e.to));
        if (m > 0)
            perKm = Math.min(perKm, (e.cost * 1000) / m);
    }
    // Rounded down, and a hair below, so that rounding in another reader's
    // distance cannot put an edge under the bound.
    const costPerKm = Number.isFinite(perKm) ? Math.floor(perKm * (1 - 1e-9)) : 0;
    const builder = new MokujiBuilder({ docsPerPayloadBlock: 1 });
    terms.forEach((t, d) => {
        const level = Number(t[0]);
        const vs = members.get(t);
        const n = [];
        const u = [];
        const tq = [];
        const qq = [];
        vs.forEach((v, i) => {
            const ts = tOf.get(v) ?? [];
            for (let j = 0; j < ts.length; j += 3)
                tq.push(i, ts[j], ts[j + 1], ts[j + 2]);
            const qs = qOf.get(v) ?? [];
            for (let j = 0; j < qs.length; j += 5)
                qq.push(i, ...qs.slice(j, j + 5));
            n.push(written[v][0], written[v][1], ...vertexExtra[v]);
            for (const other of [...levelsOf[v]].sort((x, y) => x - y))
                if (other !== level)
                    u.push(i, key(other, v));
        });
        const e = [];
        for (const x of leaving.get(t) ?? [])
            e.push(placeAt.get(`${level}:${x.from}`), key(level, x.to), x.cost, ...(linked ? [x.link ?? 0] : []), ...(x.extra ?? []));
        // The cells around it: of its level's precision, those holding the
        // cells next to it all round (for a coarse cell, all along its sides).
        const [x0, y0, x1, y1] = boundsOf(t.slice(1));
        const [sizeLon, sizeLat] = sizeOf(precisions[level]);
        const nx = Math.round((x1 - x0) / sizeLon), ny = Math.round((y1 - y0) / sizeLat);
        const around = new Set();
        const ring = (i, j) => {
            const y = y0 + (j + 0.5) * sizeLat;
            if (y < -90 || y > 90)
                return;
            const doc = docAt(((((x0 + (i + 0.5) * sizeLon + 180) % 360) + 360) % 360) - 180, y, level);
            if (doc !== undefined && doc !== d)
                around.add(doc);
        };
        // Round the sides only, not across the inside.
        for (let i = -1; i <= nx; i++) {
            ring(i, -1);
            ring(i, ny);
        }
        for (let j = 0; j < ny; j++) {
            ring(-1, j);
            ring(nx, j);
        }
        const r = [...around].sort((a, b) => a - b);
        const id = builder.addDocument(JSON.stringify({ n, e, u, r, ...(tq.length ? { t: tq } : {}), ...(qq.length ? { q: qq } : {}) }));
        if (id !== d)
            throw new Error(`document ${id} written as ${d}`);
        builder.addPosting(t, d);
    });
    const levelStarts = precisions.map((_, level) => {
        const first = terms.findIndex((t) => Number(t[0]) >= level);
        return first < 0 ? terms.length : first;
    });
    const params = {
        precisions,
        ...(coarsePrecisions.some((c, level) => c !== precisions[level]) ? { "coarse-precisions": coarsePrecisions } : {}),
        "level-starts": levelStarts,
        "local-bits": localBits,
        "vertex-width": vertexWidth,
        "edge-width": edgeWidth,
        cost,
    };
    if (costPerKm > 0)
        params["cost-per-km"] = costPerKm;
    if (linked)
        params["edge-link"] = 3;
    if (input.turnBack)
        params["turn-back"] = [input.turnBack.place, input.turnBack.mask];
    const metadata = input.metadata;
    return builder.finish(encodeMetadata({
        ...metadata,
        generatorParams: { ...writeParams({ docsPerPayloadBlock: 1 }), ...(metadata.generatorParams ?? {}) },
        tokenizerId: "identity",
        profile: { id: PROFILE, params },
    }));
}
async function sha256(bytes) {
    if (!globalThis.crypto?.subtle)
        throw new RoutingError("hashing the network file needs WebCrypto (crypto.subtle)");
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
    return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}
/** The network file given, opened, once it is known to be the one `input`
 * writes, cell for cell, and to have a digest to bind to; and the source
 * entry that binds a file to it. Its payloads are compared, not its bytes,
 * which a deflate on another runtime may write differently. @internal */
export async function boundNetwork(input, network) {
    const index = await MokujiIndex.open(new Blob([new Uint8Array(network)]));
    paramsOf(index);
    const fresh = await MokujiIndex.open(new Blob([new Uint8Array(await writeGraph(input))]));
    const docs = Array.from({ length: fresh.numDocs }, (_, d) => d);
    let same = index.numDocs === fresh.numDocs && JSON.stringify(index.profile) === JSON.stringify(fresh.profile);
    if (same) {
        const [given, wanted] = await Promise.all([index.payloadSpan(docs), fresh.payloadSpan(docs)]);
        same = given.every((text, d) => text === wanted[d]);
    }
    if (!same)
        throw new RoutingError("the network file was not written from this input");
    if (index.digest === null)
        throw new RoutingError("the network file has no digest to bind to");
    return { index, source: { contentHash: `sha2-256:${await sha256(network)}`, bound: { digest: index.digest, length: network.length } } };
}
/** A graph-lines file (PROFILES.md, Candidates) of the network `input`
 * describes, bound to `network`, the file writeGraph wrote from it: `lines`
 * has one for each of `input.edges`, in its order. */
export async function writeLines(input, network, lines, options = {}) {
    const head = options.head ?? 1;
    if (!isInt(head) || head < 1)
        throw new RoutingError("head is 1 or more");
    if (lines.length !== input.edges.length)
        throw new RoutingError("lines are not one for each edge");
    const { source } = await boundNetwork(input, network);
    const { written, terms, cellOf, edgePlace } = layout(input);
    const edges = input.edges;
    const rest = (j) => lines[j].head ?? [];
    for (let j = 0; j < lines.length; j++) {
        if (rest(j).length !== head - 1 || !rest(j).every(isInt))
            throw new RoutingError(`edge ${j}'s head is not ${head - 1} integers`);
        for (const [lon, lat] of lines[j].points ?? [])
            if (!(Math.abs(lon) <= 180 && Math.abs(lat) <= 90))
                throw new RoutingError(`a point of edge ${j}'s line is not on the earth`);
    }
    // An edge the other way with the same line reversed, attributes and head,
    // written before it: its item is named instead of repeated.
    const same = (j, r) => {
        const a = lines[j], b = lines[r];
        const pa = a.points ?? [], pb = b.points ?? [];
        return (pa.length === pb.length &&
            pa.every((p, i) => p[0] === pb[pb.length - 1 - i][0] && p[1] === pb[pb.length - 1 - i][1]) &&
            JSON.stringify(a.attributes ?? null) === JSON.stringify(b.attributes ?? null) &&
            JSON.stringify(rest(j)) === JSON.stringify(rest(r)));
    };
    const byEnds = new Map();
    edges.forEach((e, j) => {
        const k = `${e.level}:${e.from}:${e.to}`;
        (byEnds.get(k) ?? byEnds.set(k, []).get(k)).push(j);
    });
    const named = new Int32Array(edges.length).fill(-1); // the edge whose item it names
    const owns = new Uint8Array(edges.length); // whether an edge's item is named by another
    if (options.reverse !== false) {
        edges.forEach((e, j) => {
            for (const r of byEnds.get(`${e.level}:${e.to}:${e.from}`) ?? []) {
                if (r < j && named[r] < 0 && !owns[r] && same(j, r)) {
                    named[j] = r;
                    owns[r] = 1;
                    break;
                }
            }
        });
    }
    const leaving = new Map();
    edges.forEach((e, j) => {
        const t = cellOf(e.from, e.level);
        (leaving.get(t) ?? leaving.set(t, []).get(t)).push(j);
    });
    const builder = new MokujiBuilder({ docsPerPayloadBlock: 1 });
    terms.forEach((t, d) => {
        const l = [];
        const a = [];
        const attrAt = new Map();
        for (const j of leaving.get(t) ?? []) {
            if (named[j] >= 0) {
                l.push(edgePlace[named[j]] + 1);
                continue;
            }
            const line = lines[j];
            let attr = -1;
            if (line.attributes) {
                const k = JSON.stringify(line.attributes);
                if (!attrAt.has(k)) {
                    attrAt.set(k, a.length);
                    a.push(line.attributes);
                }
                attr = attrAt.get(k);
            }
            const item = [attr, ...rest(j)];
            let [x, y] = written[edges[j].from];
            for (const [lon, lat] of line.points ?? []) {
                const px = Math.round(lon * 1e6), py = Math.round(lat * 1e6);
                item.push(px - x, py - y);
                [x, y] = [px, py];
            }
            l.push(item);
        }
        const id = builder.addDocument(JSON.stringify({ l, a }));
        if (id !== d)
            throw new Error(`document ${id} written as ${d}`);
    });
    // Read by document ID: one term, which no reader asks for, as a file needs one.
    builder.addPosting("lines", 0);
    const metadata = options.metadata ?? {};
    return builder.finish(encodeMetadata({
        ...metadata,
        sources: [source, ...(metadata.sources ?? [])],
        generatorParams: { ...writeParams({ docsPerPayloadBlock: 1 }), ...(metadata.generatorParams ?? {}) },
        tokenizerId: "identity",
        profile: { id: LINES_PROFILE, params: head === 1 ? {} : { head } },
    }));
}
