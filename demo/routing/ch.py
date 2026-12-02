#!/usr/bin/env python3
"""Contraction hierarchies over graph.py's roads, as a second file beside
roads.mokuji, named by its keys.

    python3 ch.py segments.jsonl roads.mokuji roads-ch.mokuji

Every vertex is contracted in turn, least important first, until `--core`
(2,000) are left. Contracting a vertex removes it, and adds a shortcut
between two of its neighbours where it lay on the only quickest way between
them; the edges it had then, to vertices ranked above it, are its edges in
the hierarchy. Those left are the core, joined by what edges and shortcuts
remain, and read whole.

The documents are roads.mokuji's cells, in its order, so a vertex's key
names its document here too, then the core, `top`. Payload, JSON:

  n  the cell's vertices' points, as in roads.mokuji
  u  up: [place, other key, tenths, middle key], an edge from the vertex
     to one ranked above it; the middle key is -1 for a road, else the
     vertex the shortcut was made by contracting
  d  down: [place, other key, tenths, middle key], an edge to the vertex
     from one ranked above it

and `top`, the core: `k` its vertices' keys, `n` their points, and `e` the
edges between them, as [index from, index to, tenths, middle key].

A shortcut's two halves are edges of its middle vertex, one down into it
and one up from it, so unpacking it reads the middle vertex's cell. The
file records roads.mokuji's digest (SPEC.md 6.1), and route.py refuses a
pair that does not match.
"""

import argparse
import hashlib
import heapq
import json
import pathlib
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent.parent / "python"))
from graph import cells_of, load  # noqa: E402
from mokuji import MokujiIndex  # noqa: E402
from mokuji.reader import Bound, Provenance  # noqa: E402
from mokuji.writer import Builder, Metadata, WriteOptions  # noqa: E402

SETTLE = 60  # the most vertices a witness search settles


def contract(n, edges, core, settle=SETTLE):
    out = [dict() for _ in range(n)]  # w -> (tenths, middle)
    inn = [dict() for _ in range(n)]
    for a, b, t, _ in edges:
        if a != b and (b not in out[a] or t < out[a][b][0]):
            out[a][b] = (t, -1)
            inn[b][a] = (t, -1)
    done = [False] * n
    deleted = [0] * n
    up = [None] * n  # the edges a vertex had when contracted
    down = [None] * n

    def witness(u, v, limit, targets):
        # Dijkstra from u, not through v, at most `settle` vertices and cost `limit`.
        dist = {u: 0}
        heap = [(0, u)]
        seen = 0
        left = set(targets)
        while heap and left and seen < settle:
            g, x = heapq.heappop(heap)
            if g > dist[x]:
                continue
            left.discard(x)
            seen += 1
            if g > limit:
                break
            for y, (t, _) in out[x].items():
                if y != v and g + t < dist.get(y, 1 << 60):
                    dist[y] = g + t
                    heapq.heappush(heap, (g + t, y))
        return dist

    def shortcuts(v):
        found = []
        outs = list(out[v].items())
        for u, (tu, _) in inn[v].items():
            targets = [w for w, _ in outs if w != u]
            if not targets:
                continue
            limit = tu + max(t for w, (t, _) in outs if w != u)
            dist = witness(u, v, limit, targets)
            for w, (tw, _) in outs:
                if w != u and dist.get(w, 1 << 60) > tu + tw:
                    found.append((u, w, tu + tw))
        return found

    def priority(v):
        return len(shortcuts(v)) - len(out[v]) - len(inn[v]) + deleted[v]

    heap = [(priority(v), v) for v in range(n)]
    heapq.heapify(heap)
    left = n
    order = []
    while left > core:
        p, v = heapq.heappop(heap)
        if done[v]:
            continue
        q = priority(v)
        if heap and q > heap[0][0]:
            heapq.heappush(heap, (q, v))
            continue
        for u, w, t in shortcuts(v):
            if w not in out[u] or t < out[u][w][0]:
                out[u][w] = (t, v)
                inn[w][u] = (t, v)
        up[v] = dict(out[v])
        down[v] = dict(inn[v])
        for w in out[v]:
            del inn[w][v]
            deleted[w] += 1
        for u in inn[v]:
            del out[u][v]
            deleted[u] += 1
        out[v], inn[v] = {}, {}
        done[v] = True
        order.append(v)
        left -= 1
        if left % 20000 == 0:
            print(f"  {left} left", file=sys.stderr)
    remaining = [v for v in range(n) if not done[v]]
    return up, down, remaining, {v: dict(out[v]) for v in remaining}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("segments")
    parser.add_argument("roads", help="roads.mokuji, built from the same segments")
    parser.add_argument("out")
    parser.add_argument("--core", type=int, default=2000)
    args = parser.parse_args()

    t0 = time.time()
    points, edges = load(args.segments)
    names, members, key = cells_of(points, edges)
    roads = MokujiIndex.open(args.roads, resident_dictionary=True)
    # Named by roads.mokuji's keys: its street cells, in its order.
    for d, name in enumerate(names):
        hit = roads.exact(name)
        if hit is None or roads.implied(hit).docs[0] != d:
            raise SystemExit(f"{args.roads} does not have the cells of {args.segments}")
    if roads.digest is None:
        raise SystemExit(f"{args.roads} has no digest to bind to")
    up, down, core, core_out = contract(len(points), edges, args.core)

    def k(v):
        return -1 if v < 0 else key[v]

    payloads = []
    for d, name in enumerate(names):
        n, u, dn = [], [], []
        for i, v in enumerate(members[d]):
            n += [round(points[v][0] * 1e6), round(points[v][1] * 1e6)]
            for w, (t, m) in (up[v] or {}).items():
                u += [i, key[w], t, k(m)]
            for w, (t, m) in (down[v] or {}).items():
                dn += [i, key[w], t, k(m)]
        payloads.append((name, {"n": n, "u": u, "d": dn}))
    index = {v: i for i, v in enumerate(core)}
    payloads.append(("top", {
        "k": [key[v] for v in core],
        "n": [x for v in core for x in (round(points[v][0] * 1e6), round(points[v][1] * 1e6))],
        "e": [x for v in core for w, (t, m) in core_out[v].items() for x in (index[v], index[w], t, k(m))],
    }))

    options = WriteOptions(docs_per_payload_block=1, has_freqs=False)
    builder = Builder(options)
    for _, payload in payloads:
        builder.add_document(json.dumps(payload, separators=(",", ":")))
    for name, doc in sorted(((name, d) for d, (name, _) in enumerate(payloads)), key=lambda x: x[0].encode()):
        builder.add_posting(name, doc)
    # The file it is bound to, as SPEC.md 6.1 records it: a key here means
    # nothing against any other roads.mokuji.
    length = pathlib.Path(args.roads).stat().st_size
    content = "sha2-256:" + hashlib.sha256(pathlib.Path(args.roads).read_bytes()).hexdigest()
    # And the segments the graph is read from, as roads.mokuji records them.
    segments = "sha2-256:" + hashlib.sha256(pathlib.Path(args.segments).read_bytes()).hexdigest()
    record = pathlib.Path(args.segments + ".source")
    where = json.loads(record.read_text()) if record.exists() else {}
    meta = Metadata(
        sources=[
            Provenance(content, None, None, None, Bound(roads.digest, length)),
            Provenance(segments, where.get("uri"), where.get("retrieved"), where.get("modified")),
        ],
        generator_params={**options.params(), "core": args.core, "settle": SETTLE},
        tokenizer_id="space-split",
        attrs={"cell-precision": roads.attrs["cell-precision"], "place-bits": "16", "core": str(len(core))},
        license=roads.license,
        attribution=roads.attribution,
    )
    pathlib.Path(args.out).write_bytes(builder.finish(meta.encode()))
    # A shortcut is kept once, by whichever end went first, or in the core.
    below = sum(1 for v in range(len(points)) for m in (*(up[v] or {}).values(), *(down[v] or {}).values()) if m[1] >= 0)
    among = sum(1 for v in core for m in core_out[v].values() if m[1] >= 0)
    print(f"{args.out}: {len(points)} vertices, {len(core)} in the core with {len(payloads[-1][1]['e']) // 4} edges "
          f"({among} of them shortcuts), {below} shortcuts below it, in {time.time() - t0:.0f} s", file=sys.stderr)


if __name__ == "__main__":
    main()
