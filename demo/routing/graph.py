#!/usr/bin/env python3
"""Read a road network, and write it as a corpus of cells that a route can be
found in a cell at a time.

A road network is not text, and a route is not a search, but the graph can be
cut into geohash cells, and a cell is a term: its document holds the cell's
vertices and every edge at one of them. A vertex is named by its cell's
document and its place in the cell, `doc * 65536 + place`, so an edge into
another cell says which document to read next, by its ID, without the
dictionary. A route search reads the cells it reaches, not the file.

    python3 graph.py segments.jsonl --out roads.tsv

The roads are Overture's, as fetch-roads.sh fetched them; route.py reads
them again to check its routes against Dijkstra over the whole graph.

Output, one line a cell, in geohash order, which is document order:

    <cell>\\t{"n": [lon * 1e6, lat * 1e6, ...], "e": [place, other's key, tenths of a second, ...],
             "r": [docs of the cells around], "m": [place, its key among the main roads, ...]}

and then the main roads alone, in cells a precision coarser, for a search
that keeps to them away from its ends (route.py --levels):

    ~<cell>\\t{"n": [lon * 1e6, lat * 1e6, key among the streets, ...],
              "e": [place, other's key among the streets, among the main roads, tenths, ...]}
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
# main roads, which --levels keeps to away from the ends.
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
    (connector, its point, connector, its point, metres, the line between)."""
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
        yield ca["connector_id"], pa, cb["connector_id"], pb, db - da, [pa, *between, pb]


def load(path, bbox=BBOX):
    """The roads in `path` (fetch-roads.sh) as a graph: points [(lon, lat)]
    (rounded to 1e-6°, as they are written) and edges [(a, b, tenths of a
    second, on a main road)], each listed once and driven both ways.

    A vertex is a connector, where segments meet; an edge is a segment's
    stretch between two of them, as long as its line is there and as fast as
    its class (SPEED). Only what lies in `bbox` is kept, and of that only the
    largest piece of the network, so that a point never snaps to a junction
    that leads nowhere."""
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
            for ca, pa, cb, pb, m, _ in stretches(seg):
                if not all(xmin <= x <= xmax and ymin <= y <= ymax for x, y in (pa, pb)):
                    continue
                a, b = vertex(ca, pa), vertex(cb, pb)
                if a == b:
                    continue
                edges.append((a, b, max(1, math.ceil(m / (kmh / 3.6) * 10)), main))
    parent = list(range(len(points)))

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for a, b, _, _ in edges:
        parent[find(a)] = find(b)
    sizes = {}
    for v in range(len(points)):
        sizes[find(v)] = sizes.get(find(v), 0) + 1
    biggest = max(sizes, key=sizes.get)
    kept = [v for v in range(len(points)) if find(v) == biggest]
    new = {v: i for i, v in enumerate(kept)}
    return [points[v] for v in kept], [(new[a], new[b], t, main) for a, b, t, main in edges if a in new]


def cells_of(points, edges):
    """The cells, in geohash order, and each vertex's key."""
    cell = [geohash(lat, lon) for lon, lat in points]
    names = sorted(set(cell))
    doc = {c: d for d, c in enumerate(names)}
    members = [[] for _ in names]
    key = [0] * len(points)
    for v, c in enumerate(cell):
        key[v] = doc[c] * 65536 + len(members[doc[c]])
        members[doc[c]].append(v)
    return names, members, key


def main_cells_of(points, edges, first_doc):
    """The main roads on their own, in cells a precision coarser, numbered
    from `first_doc` on: their names and each main-road vertex's key there."""
    on_main = sorted({v for a, b, _, main in edges if main for v in (a, b)})
    cell = {v: geohash(points[v][1], points[v][0], PRECISION - 1) for v in on_main}
    names = sorted(set(cell.values()))
    doc = {c: first_doc + d for d, c in enumerate(names)}
    count = {}
    key = {}
    for v in on_main:
        d = doc[cell[v]]
        key[v] = d * 65536 + count.get(d, 0)
        count[d] = count.get(d, 0) + 1
    return names, key


def corpus(points, edges):
    names, members, key = cells_of(points, edges)
    doc = {c: d for d, c in enumerate(names)}
    main_names, main_key = main_cells_of(points, edges, len(names))
    at = [[] for _ in names]
    for a, b, t, _ in edges:
        at[key[a] // 65536].append((key[a] % 65536, key[b], t))
        at[key[b] // 65536].append((key[b] % 65536, key[a], t))
    sx, sy = cell_size()
    for d, name in enumerate(names):
        n = []
        for v in members[d]:
            n += [round(points[v][0] * 1e6), round(points[v][1] * 1e6)]
        e = [x for edge in at[d] for x in edge]
        # The cells around, for a reader that reads them in the same round.
        lon, lat = points[members[d][0]]
        ring = sorted({doc[c] for dx in (-1, 0, 1) for dy in (-1, 0, 1)
                       if (c := geohash(lat + dy * sy, lon + dx * sx)) in doc and c != name})
        # A main-road vertex's key among the main roads, to go up to them.
        up = [x for i, v in enumerate(members[d]) if v in main_key for x in (i, main_key[v])]
        yield name + "\t" + json.dumps({"n": n, "e": e, "r": ring, "m": up}, separators=(",", ":"))
    # The main roads' cells, after the streets': `~` and the cell, each main
    # vertex's point and key among the streets, and the main edges at it, with
    # the other end's keys among the streets and among the main roads.
    members_main = [[] for _ in main_names]
    for v, k in main_key.items():
        members_main[k // 65536 - len(names)].append(v)
    main_at = [[] for _ in main_names]
    for a, b, t, main in edges:
        if main:
            main_at[main_key[a] // 65536 - len(names)].append((main_key[a] % 65536, key[b], main_key[b], t))
            main_at[main_key[b] // 65536 - len(names)].append((main_key[b] % 65536, key[a], main_key[a], t))
    for d, name in enumerate(main_names):
        vs = sorted(members_main[d], key=lambda v: main_key[v])
        n = [x for v in vs for x in (round(points[v][0] * 1e6), round(points[v][1] * 1e6), key[v])]
        e = [x for edge in main_at[d] for x in edge]
        yield "~" + name + "\t" + json.dumps({"n": n, "e": e}, separators=(",", ":"))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("segments", nargs="?", default="segments.jsonl", help="from fetch-roads.sh")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    points, edges = load(args.segments)
    with open(args.out, "w") as f:
        for line in corpus(points, edges):
            f.write(line + "\n")
    streets = len(cells_of(points, edges)[0])
    mains = len(main_cells_of(points, edges, streets)[0])
    print(f"{len(points)} vertices, {len(edges)} edges, {streets} cells of streets, {mains} of main roads")


if __name__ == "__main__":
    main()
