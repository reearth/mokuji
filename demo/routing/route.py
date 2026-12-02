#!/usr/bin/env python3
"""Find the quickest route between two points in an index built from graph.py,
a cell at a time, and check it against Dijkstra over the whole graph.

    python3 route.py roads.mokuji 139.6123 35.7881 139.7209 35.7778
    python3 route.py roads.mokuji --table
    python3 route.py roads.mokuji --sample 60

Only two kinds of read touch the file after it is opened:

1. The cells around the two points, looked up by their geohash in the
   dictionary (held whole, so the lookup itself reads nothing) and read in
   one round, to snap each point to the nearest vertex.
2. A* over the vertices. When an edge that would improve on the best time
   known leads into a cell not read yet, that cell's payload is read by its
   document ID, which the edge's key carries. With `--ring`, the cells around
   the one the search is in come in the same round; with `--levels` too,
   only around street cells near the ends.

With `--levels`, the search takes streets only within `--near` km (1.5) of either
end, and further out only the main roads, from their own cells a precision
coarser (the `~` documents): cells 32 times the area, holding only the main
roads' vertices. The route can be slower than the quickest, where a street
far from both ends would have saved time.

A *round* is a set of reads made at once: over a network, what a route
costs in waiting is rounds times the round trip, and in transfer, bytes.
"""

import argparse
import heapq
import json
import pathlib
import random
import sys

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent.parent / "python"))
from graph import BBOX, FASTEST_KMH, PRECISION, cell_size, cells_of, geohash, load, metres  # noqa: E402
from mokuji import MokujiIndex  # noqa: E402


class Roads:
    def __init__(self, path):
        self.index = MokujiIndex.open(str(path), resident_dictionary=True)
        # What graph.py wrote, as the file says it (mokuji build --meta).
        attrs = self.index.attrs or {}
        if (str(attrs.get("cell-precision")), str(attrs.get("place-bits"))) != (str(PRECISION), "16"):
            raise SystemExit(f"{path} is not a file of graph.py's cells (attrs {attrs})")
        self.cells = {}  # doc -> {"n", "e", "r", "out"}
        self.rounds = 0

    def load(self, docs, extra=()):
        """Read the cells of `docs` not read yet, and with them those of
        `extra`, in one round; none if `docs` are all read."""
        if all(d is None or d in self.cells for d in docs):
            return
        want = sorted({d for d in [*docs, *extra] if d is not None and d not in self.cells})
        self.rounds += 1
        for d, text in zip(want, self.index.payload_span(want)):
            cell = json.loads(text)
            out = {}
            e = cell["e"]
            # A street cell's edges come in threes, a main road cell's in fours.
            width = 3 if "r" in cell else 4
            for i in range(0, len(e), width):
                out.setdefault(e[i], []).append(tuple(e[i + 1 : i + width]))
            cell["out"] = out
            if "m" in cell:
                cell["up"] = dict(zip(cell["m"][0::2], cell["m"][1::2]))
            self.cells[d] = cell

    def docs_around(self, lon, lat):
        sx, sy = cell_size()
        terms = [geohash(lat + dy * sy, lon + dx * sx) for dx in (-1, 0, 1) for dy in (-1, 0, 1)]
        return [None if e is None else self.index.implied(e).docs[0] for e in self.index.exact_many(terms)]

    def point(self, key):
        n = self.cells[key // 65536]["n"]
        i = key % 65536 * 2
        return n[i] / 1e6, n[i + 1] / 1e6

    def nearest(self, lon, lat, docs):
        best = None
        for d in set(docs) - {None}:
            n = self.cells[d]["n"]
            for i in range(0, len(n), 2):
                m = metres(lon, lat, n[i] / 1e6, n[i + 1] / 1e6)
                if best is None or m < best[0]:
                    best = (m, d * 65536 + i // 2)
        return None if best is None else best[1]

    def route(self, start, end, ring=False):
        around_a, around_b = self.docs_around(*start), self.docs_around(*end)
        self.load(around_a + around_b)
        a, b = self.nearest(*start, around_a), self.nearest(*end, around_b)
        if a is None or b is None:
            return None
        goal = self.point(b)
        # The bound: the straight line at the fastest speed, in tenths of a second.
        fastest = FASTEST_KMH / 3.6

        def bound(key):
            return metres(*self.point(key), *goal) / fastest * 10

        best = {a: 0}
        prev = {}
        heap = [(bound(a), 0, a)]
        while heap:
            _, g, key = heapq.heappop(heap)
            if g > best[key]:
                continue
            if key == b:
                break
            cell = self.cells[key // 65536]
            better = [(other, g + t) for other, t in cell["out"].get(key % 65536, ()) if g + t < best.get(other, float("inf"))]
            if not better:
                continue
            self.load([other // 65536 for other, _ in better], cell["r"] if ring else ())
            for other, ng in better:
                # Two edges to one vertex: only the quicker counts.
                if ng >= best.get(other, float("inf")):
                    continue
                best[other] = ng
                prev[other] = key
                heapq.heappush(heap, (ng + bound(other), ng, other))
        if b not in best:
            return None
        path = [b]
        while path[-1] in prev:
            path.append(prev[path[-1]])
        return {"from": a, "to": b, "tenths": best[b], "path": path[::-1]}

    def route_levels(self, start, end, near_km=1.5, ring=False):
        """As route, with streets only near the ends (see the top). The
        landing page (site/app.js, Roads.route) runs this in the browser;
        change the two together."""
        around_a, around_b = self.docs_around(*start), self.docs_around(*end)
        self.load(around_a + around_b)
        a, b = self.nearest(*start, around_a), self.nearest(*end, around_b)
        if a is None or b is None:
            return None
        goal = self.point(b)
        fastest = FASTEST_KMH / 3.6
        # Vertices are named by their keys among the streets; a main-road
        # vertex reached by a main road has its point and main key from there.
        pos = {a: self.point(a), b: goal}
        main_key = {}

        def bound(key):
            return metres(*pos[key], *goal) / fastest * 10

        origin = pos[a]

        def near(key):
            return min(metres(*pos[key], *origin), metres(*pos[key], *goal)) <= near_km * 1000

        best = {a: 0}
        prev = {}
        heap = [(bound(a), 0, a)]
        while heap:
            _, g, key = heapq.heappop(heap)
            if g > best[key]:
                continue
            if key == b:
                break
            moves = []
            around = ()
            if near(key):
                self.load([key // 65536])
                cell = self.cells[key // 65536]
                moves = [(other, g + t, None) for other, t in cell["out"].get(key % 65536, ())]
                # With the ring, a street cell's neighbours come with the
                # cells its moves land in, as in route.
                if ring:
                    around = cell["r"]
            else:
                if key not in main_key:
                    # Reached by a street: on a main road, if its cell says so.
                    cell = self.cells.get(key // 65536)
                    if cell is None or key % 65536 not in cell["up"]:
                        continue
                    main_key[key] = cell["up"][key % 65536]
                mk = main_key[key]
                self.load([mk // 65536])
                main = self.cells[mk // 65536]
                moves = [(other, g + t, other_main) for other, other_main, t in main["out"].get(mk % 65536, ())]
            moves = [m for m in moves if m[1] < best.get(m[0], float("inf"))]
            if not moves:
                continue
            # The cells the moves land in, for their points: the streets' for
            # a street, the main roads' for a main road.
            self.load([(other if other_main is None else other_main) // 65536 for other, _, other_main in moves], around)
            for other, ng, other_main in moves:
                # Two edges to one vertex: only the quicker counts.
                if ng >= best.get(other, float("inf")):
                    continue
                if other_main is None:
                    pos[other] = self.point(other)
                else:
                    main_key[other] = other_main
                    n = self.cells[other_main // 65536]["n"]
                    i = other_main % 65536 * 3
                    pos[other] = (n[i] / 1e6, n[i + 1] / 1e6)
                best[other] = ng
                prev[other] = key
                heapq.heappush(heap, (ng + bound(other), ng, other))
        if b not in best:
            return None
        path = [b]
        while path[-1] in prev:
            path.append(prev[path[-1]])
        return {"from": a, "to": b, "tenths": best[b], "line": [pos[k] for k in path[::-1]]}


# Stations in the box, for routes of growing length from 和光市.
STATIONS = {
    "和光市": (139.6123, 35.7881),
    "成増": (139.6314, 35.7776),
    "朝霞台": (139.5866, 35.8140),
    "志木": (139.5806, 35.8367),
    "練馬": (139.6542, 35.7377),
    "赤羽": (139.7209, 35.7778),
}
TABLE = [("和光市", "成増"), ("和光市", "朝霞台"), ("和光市", "志木"), ("和光市", "練馬"), ("和光市", "赤羽"), ("志木", "赤羽")]


def dijkstra(points, edges, key, a, b):
    """The same question over the whole graph in memory, by the same keys."""
    vertex = {k: v for v, k in enumerate(key)}
    adj = {}
    for x, y, t, _ in edges:
        adj.setdefault(x, []).append((y, t))
    best = {vertex[a]: 0}
    heap = [(0, vertex[a])]
    while heap:
        g, v = heapq.heappop(heap)
        if v == vertex[b]:
            return g
        if g > best[v]:
            continue
        for w, t in adj.get(v, ()):
            if g + t < best.get(w, float("inf")):
                best[w] = g + t
                heapq.heappush(heap, (g + t, w))
    return None


def run(path, start, end, how, check, near_km=1.5):
    roads = Roads(path)
    opened = roads.index.stats.bytes
    if how.startswith("levels"):
        found = roads.route_levels(start, end, near_km, ring=how == "levels-ring")
    else:
        found = roads.route(start, end, how == "ring")
    stats = roads.index.stats
    row = {
        "km": metres(*start, *end) / 1000,
        "found": found is not None,
        "minutes": None if found is None else found["tenths"] / 600,
        "rounds": roads.rounds,
        "cells": len(roads.cells),
        "requests": stats.requests,
        "kb": (stats.bytes - opened) / 1024,
        "opened_kb": opened / 1024,
    }
    if found and check:
        row["dijkstra_minutes"] = dijkstra(*check, found["from"], found["to"]) / 600
    return row


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("index")
    parser.add_argument("coords", nargs="*", type=float, help="lon lat lon lat")
    parser.add_argument("--ring", action="store_true", help="read the cells around each street cell in the same round")
    parser.add_argument("--levels", action="store_true", help="streets near the ends, main roads further out")
    parser.add_argument("--near", type=float, default=1.5, help="with --levels, km from either end within which streets are taken")
    parser.add_argument("--sample", type=int, default=0, help="this many random routes, with levels and the ring against the quickest")
    parser.add_argument("--table", action="store_true", help="routes of growing length, each way of reading")
    parser.add_argument("--segments", default=str(HERE / "segments.jsonl"), help="as given to graph.py, for the check")
    args = parser.parse_args()
    points, edges = load(args.segments)
    check = (points, edges, cells_of(points, edges)[2])

    if args.table:
        print("| Route | Straight line | Quickest | Cells only: rounds, cells, KB | With the ring | With levels | Levels and the ring | Levels' route |")
        print("|---|---|---|---|---|---|---|---|")
        for a, b in TABLE:
            start, end = STATIONS[a], STATIONS[b]
            plain, ring, levels, both = (
                run(args.index, start, end, how, check, args.near) for how in ("plain", "ring", "levels", "levels-ring")
            )
            assert both["minutes"] == levels["minutes"] or both["found"] != levels["found"], (levels, both)
            # A* with a bound that never overestimates finds the quickest.
            for r in (plain, ring):
                assert abs(r["minutes"] - r["dijkstra_minutes"]) < 1e-9, r
            cost = lambda r: f"{r['rounds']}, {r['cells']}, {r['kb']:.0f}"
            slower = (levels["minutes"] / plain["minutes"] - 1) * 100
            print(f"| {a} → {b} | {plain['km']:.1f} km | {plain['minutes']:.1f} min | {cost(plain)} | {cost(ring)} | {cost(levels)} | {cost(both)} | "
                  f"{levels['minutes']:.1f} min{f' (+{slower:.1f}%)' if slower > 0.05 else ''} |")
        print(f"\nOpening the file read {plain['opened_kb']:.0f} KB, not counted above.")
        return

    if args.sample:
        # Pairs of points drawn at random in the box, the same at every run:
        # how much slower the route with levels and the ring is than the quickest.
        rng = random.Random(3)
        x0, y0, x1, y1 = BBOX
        roads = Roads(args.index)
        slower = []
        for _ in range(args.sample):
            start = (rng.uniform(x0 + 0.02, x1 - 0.02), rng.uniform(y0 + 0.02, y1 - 0.02))
            end = (rng.uniform(x0 + 0.02, x1 - 0.02), rng.uniform(y0 + 0.02, y1 - 0.02))
            roads.cells, roads.rounds = {}, 0
            levels = roads.route_levels(start, end, args.near, ring=True)
            roads.cells, roads.rounds = {}, 0
            quickest = roads.route(start, end)
            if levels and quickest:
                slower.append(levels["tenths"] / quickest["tenths"] - 1)
        n = len(slower)
        print(f"{n} routes found of {args.sample}: {sum(x < 1e-9 for x in slower)} the quickest, "
              f"{sum(1e-9 <= x <= 0.01 for x in slower)} up to 1% slower, {sum(0.01 < x <= 0.1 for x in slower)} up to 10%, "
              f"{sum(x > 0.1 for x in slower)} more, at most {max(slower) * 100:.1f}%")
        return

    if len(args.coords) != 4:
        parser.error("give lon lat lon lat, or --table")
    how = ("levels-ring" if args.ring else "levels") if args.levels else "ring" if args.ring else "plain"
    row = run(args.index, tuple(args.coords[:2]), tuple(args.coords[2:]), how, check, args.near)
    print(json.dumps(row, indent=1))


if __name__ == "__main__":
    main()
