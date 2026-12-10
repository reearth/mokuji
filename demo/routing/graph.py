#!/usr/bin/env python3
"""Read a road network, and write it as the vertices and edges build.mjs
writes a `graph-cells` file from (PROFILES.md).

    python3 graph.py segments.jsonl --out roads.json

The roads are Overture's, as fetch-roads.sh fetched them. A vertex is a
connector, an edge a segment's stretch between two, one way: a road open
both ways is two edges. The main roads (MAIN) are level 0, in geohash-5
cells; the rest level 1, in geohash-6. Output, one JSON object:

    {"points": [[lon, lat], ...], "edges": [[from, to, tenths of a second, level], ...]}

route.mjs reads it again to check its routes against Dijkstra over the whole
graph in memory.
"""

import argparse
import json
import math

BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz"
PRECISION = 6
# What fetch-roads.sh fetches by default: the box around 和光市.
BBOX = (139.52, 35.71, 139.73, 35.86)
# How fast each class of road is taken, in km/h: a guess at a town's
# traffic, not its limits, which Overture has for few streets. The first four are the
# main roads, level 0.
SPEED = {
    "motorway": 80,
    "trunk": 50,
    "primary": 40,
    "secondary": 35,
    "tertiary": 25,
    "residential": 15,
    "unclassified": 15,
    "living_street": 10,
}
MAIN = {"motorway", "trunk", "primary", "secondary"}
FASTEST_KMH = max(SPEED.values())


def geohash(lat, lon, precision=PRECISION):
    """The cell of `precision` characters holding (lat, lon), as mokuji's readers compute it."""
    lo = [-180.0, -90.0]
    hi = [180.0, 90.0]
    out, code = "", 0
    for i in range(precision * 5):
        axis, value = (0, lon) if i % 2 == 0 else (1, lat)
        mid = (lo[axis] + hi[axis]) / 2
        bit = value >= mid
        code = code * 2 + bit
        if bit:
            lo[axis] = mid
        else:
            hi[axis] = mid
        if i % 5 == 4:
            out += BASE32[code]
            code = 0
    return out


def cell_size(precision=PRECISION):
    """A cell's size in degrees, longitude then latitude (longitude takes the odd bit)."""
    bits = precision * 5
    return 360 / 2 ** math.ceil(bits / 2), 180 / 2 ** (bits // 2)


def metres(lon1, lat1, lon2, lat2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    h = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    return 2 * 6371008.8 * math.asin(math.sqrt(h))


def stretches(seg):
    """A segment's stretches between consecutive connectors, in order along it:
    (connector, its point, connector, its point, metres, the line between,
    and where it runs along the segment, as fractions of its length)."""
    line = seg["g"]
    steps = [metres(*line[i], *line[i + 1]) for i in range(len(line) - 1)]
    total = sum(steps)
    starts = [0]
    for m in steps:
        starts.append(starts[-1] + m)

    def at(d):
        for i, m in enumerate(steps):
            if d <= starts[i] + m or i == len(steps) - 1:
                f = 0 if m == 0 else min(max((d - starts[i]) / m, 0), 1)
                (x1, y1), (x2, y2) = line[i], line[i + 1]
                return (x1 + (x2 - x1) * f, y1 + (y2 - y1) * f)
        return tuple(line[-1])

    stops = sorted(seg["c"], key=lambda c: c["at"])
    for ca, cb in zip(stops, stops[1:]):
        da, db = ca["at"] * total, cb["at"] * total
        between = [tuple(line[i]) for i in range(1, len(line) - 1) if da < starts[i] < db]
        pa, pb = at(da), at(db)
        yield ca["connector_id"], pa, cb["connector_id"], pb, db - da, [pa, *between, pb], (ca["at"], cb["at"])


# One-way streets, after Re:Earth Whereabouts' drive-route prototype
# (proto/drive-route/prepare.py): a direction is closed by a rule that
# denies it with no `mode` or a motor vehicle's, and no `during`, `using`,
# `recognized` or `vehicle`; a one-way street is `denied` `heading:
# backward`. A rule that allows motor vehicles opens again only what it
# names: the heading it gives, or with no heading, a denial that gave none.
# A rule with no heading is about who may use the road, not which way, so it
# never opens a one-way street (where this parts from the prototype). A
# rule's `between` says where on the segment it holds. Timed and size rules,
# and turn bans, are not read.
MOTOR = {"motor_vehicle", "car", "vehicle"}
OVERLAP = 1e-6


def _for_cars(w):
    return w.get("mode") is None or bool(MOTOR & set(w["mode"]))


def _closes(rule):
    w = rule.get("when") or {}
    if rule["access_type"] != "denied" or any(w.get(k) for k in ("during", "using", "recognized", "vehicle")):
        return False
    return _for_cars(w)


def _opens(rule):
    w = rule.get("when") or {}
    if rule["access_type"] != "allowed" or w.get("during") or w.get("vehicle"):
        return False
    return bool(w.get("mode") and MOTOR & set(w["mode"])) or "at_destination" in (w.get("using") or [])


def closed(rules, lo, hi):
    """The directions closed to cars on the stretch from `lo` to `hi` of a
    segment: forward is the way its line is drawn."""
    here = [r for r in rules or [] if r.get("between") is None
            or (r["between"][0] < hi - OVERLAP and r["between"][1] > lo + OVERLAP)]
    heading = lambda r: (r.get("when") or {}).get("heading")  # noqa: E731
    both = any(_closes(r) and heading(r) is None for r in here)
    one = {heading(r) for r in here if _closes(r) and heading(r) is not None}
    if both and any(_opens(r) and heading(r) is None for r in here):
        both = False
    one -= {heading(r) for r in here if _opens(r) and heading(r) is not None}
    return {"forward", "backward"} if both else one


def load(path, bbox=BBOX):
    """The roads in `path` (fetch-roads.sh) as a graph: points [(lon, lat)]
    (rounded to 1e-6°, as they are written) and edges [(a, b, tenths of a
    second, on a main road)], each a way a car may drive, from a to b.

    A vertex is a connector, where segments meet; an edge is a segment's
    stretch between two of them, in each direction open to cars (`closed`),
    as long as its line is there and as fast as its class (SPEED). Only what
    lies in `bbox` is kept, and of that only the largest piece of the
    network in which every vertex can be driven to from every other, so that
    a point never snaps to a junction that leads nowhere, or nowhere back."""
    xmin, ymin, xmax, ymax = bbox
    index = {}
    points = []
    edges = []

    def vertex(connector, point):
        if connector not in index:
            index[connector] = len(points)
            points.append((round(point[0], 6), round(point[1], 6)))
        return index[connector]

    with open(path) as f:
        for line in f:
            seg = json.loads(line)
            if seg["class"] not in SPEED:
                continue
            kmh = SPEED[seg["class"]]
            main = seg["class"] in MAIN
            for ca, pa, cb, pb, m, _, (lo, hi) in stretches(seg):
                if not all(xmin <= x <= xmax and ymin <= y <= ymax for x, y in (pa, pb)):
                    continue
                a, b = vertex(ca, pa), vertex(cb, pb)
                if a == b:
                    continue
                t = max(1, math.ceil(m / (kmh / 3.6) * 10))
                shut = closed(seg.get("a"), lo, hi)
                if "forward" not in shut:
                    edges.append((a, b, t, main))
                if "backward" not in shut:
                    edges.append((b, a, t, main))
    keep = largest_strong(len(points), edges)
    new = {v: i for i, v in enumerate(sorted(keep))}
    return [points[v] for v in sorted(keep)], [(new[a], new[b], t, main) for a, b, t, main in edges if a in new and b in new]


def largest_strong(n, edges):
    """The largest set of vertices each of which can be driven to from each
    other (Kosaraju's algorithm, without recursion)."""
    out = [[] for _ in range(n)]
    back = [[] for _ in range(n)]
    for a, b, _, _ in edges:
        out[a].append(b)
        back[b].append(a)
    seen = [False] * n
    order = []
    for root in range(n):
        if seen[root]:
            continue
        seen[root] = True
        stack = [(root, 0)]
        while stack:
            v, i = stack[-1]
            if i < len(out[v]):
                stack[-1] = (v, i + 1)
                w = out[v][i]
                if not seen[w]:
                    seen[w] = True
                    stack.append((w, 0))
            else:
                stack.pop()
                order.append(v)
    group = [-1] * n
    sizes = []
    for root in reversed(order):
        if group[root] >= 0:
            continue
        g = len(sizes)
        group[root] = g
        stack = [root]
        count = 0
        while stack:
            v = stack.pop()
            count += 1
            for w in back[v]:
                if group[w] < 0:
                    group[w] = g
                    stack.append(w)
        sizes.append(count)
    biggest = max(range(len(sizes)), key=sizes.__getitem__)
    return {v for v in range(n) if group[v] == biggest}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("segments", nargs="?", default="segments.jsonl", help="from fetch-roads.sh")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    points, edges = load(args.segments)
    network = {
        "points": [list(p) for p in points],
        "edges": [[a, b, t, 0 if main else 1] for a, b, t, main in edges],
    }
    with open(args.out, "w") as f:
        json.dump(network, f, separators=(",", ":"))
    mains = sum(1 for e in edges if e[3])
    print(f"{len(points)} vertices, {len(edges)} edges, {mains} of them on main roads")


if __name__ == "__main__":
    main()
