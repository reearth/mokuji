#!/usr/bin/env python3
"""Draw what a search reads, for the landing page's figure of this demo.

    node route.mjs --figure search.json
    python3 figure.py search.json ../../site/routing.json

Takes route.mjs's search from 和光市 to 成増 by the hierarchy, as the landing
page runs it, and writes, in the figure's own coordinates, the cells it read,
the route it found and the roads around, for site/figures.js to draw. The roads are Overture's
(© OpenStreetMap contributors, Overture Maps Foundation, ODbL 1.0), as
fetch-roads.sh fetched them, thinned to what a figure 320 units wide shows;
the file says so too, in `license` and `attribution`.
"""

import argparse
import json
import math
import pathlib
import re

from graph import MAIN, cell_size, closed, stretches

HEIGHT = 172  # of the figure's 320 × 200, at most; the count goes to the right
WIDTH = 240  # at most, to leave the count room
TOP = 14
LEFT = 16
STEP = 1.5  # a point closer than this to the one before it is dropped


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("search", help="from route.mjs --figure")
    parser.add_argument("out")
    parser.add_argument("--segments", default=str(pathlib.Path(__file__).resolve().parent / "segments.jsonl"))
    args = parser.parse_args()

    found = json.loads(pathlib.Path(args.search).read_text())
    # The cells are the hierarchy's, of its precision.
    sx, sy = cell_size(found["precision"])
    read = found["read"]
    boxes = [cell_box(name) for name in read]
    # The window: the cells read and one more cell all round.
    x0 = min(b[0] for b in boxes) - sx
    x1 = max(b[2] for b in boxes) + sx
    y0 = min(b[1] for b in boxes) - sy
    y1 = max(b[3] for b in boxes) + sy
    squash = math.cos(math.radians((y0 + y1) / 2))
    k = min(HEIGHT / (y1 - y0), WIDTH / ((x1 - x0) * squash))
    kx = k * squash
    height = (y1 - y0) * k
    top = TOP + (HEIGHT - height) / 2

    def at(lon, lat):
        return LEFT + (lon - x0) * kx, top + (y1 - lat) * k

    def path(lines):
        # Each line thinned and snapped to half units, which a figure this
        # size cannot tell apart, then joined end to end into trails, so a
        # path of thousands of short lines is a few hundred moves.
        snapped = []
        for line in lines:
            pts = [at(*p) for p in line]
            kept = [pts[0]]
            for p in pts[1:-1]:
                if math.dist(p, kept[-1]) >= STEP:
                    kept.append(p)
            kept.append(pts[-1])
            q = [(round(x * 2), round(y * 2)) for x, y in kept]
            q = [p for i, p in enumerate(q) if i == 0 or p != q[i - 1]]
            if len(q) > 1:
                snapped.append(q)
        ends = {}
        for i, q in enumerate(snapped):
            ends.setdefault(q[0], []).append(i)
            ends.setdefault(q[-1], []).append(i)
        used = [False] * len(snapped)
        trails = []
        # Start from ends where an odd number of lines meet, so trails run
        # through the junctions in between.
        odd = lambda p: len(ends[p]) % 2 == 1  # noqa: E731
        order = sorted(range(len(snapped)), key=lambda i: not (odd(snapped[i][0]) or odd(snapped[i][-1])))
        for i in order:
            if used[i]:
                continue
            used[i] = True
            trail = list(snapped[i])
            if not odd(trail[0]) and odd(trail[-1]):
                trail.reverse()
            while True:
                nxt = next((j for j in ends[trail[-1]] if not used[j]), None)
                if nxt is None:
                    break
                used[nxt] = True
                q = snapped[nxt] if snapped[nxt][0] == trail[-1] else snapped[nxt][::-1]
                trail += q[1:]
            trails.append(trail)
        out = []
        here = (0, 0)
        for trail in trails:
            out.append("m" + numbers(moves([here, trail[0]])))
            out.append("l" + numbers(moves(trail)))
            here = trail[-1]
        text = "".join(out)
        return "M" + text[1:] if text else ""

    # The roads whose bounds meet the window, and each stretch's line by its
    # two ends, to draw the route along the roads rather than across them.
    streets, mains = [], []
    lines = {}
    with open(args.segments) as f:
        for line in f:
            seg = json.loads(line)
            xs = [x for x, _ in seg["g"]]
            ys = [y for _, y in seg["g"]]
            if min(xs) <= x1 and max(xs) >= x0 and min(ys) <= y1 and max(ys) >= y0:
                (mains if seg["class"] in MAIN else streets).append(seg["g"])
                for _, pa, _, pb, _, stretch, (lo, hi) in stretches(seg):
                    ends = (round(pa[0], 6), round(pa[1], 6)), (round(pb[0], 6), round(pb[1], 6))
                    # Each way it may be driven, as graph.py keeps it.
                    shut = closed(seg.get("a"), lo, hi)
                    if "forward" not in shut:
                        lines.setdefault(ends, stretch)
                    if "backward" not in shut:
                        lines.setdefault(ends[::-1], stretch[::-1])
    # The route's vertices, rounded as the files hold them.
    points = [(round(lon, 6), round(lat, 6)) for lon, lat in found["line"]]
    route = [points[0]]
    for pa, pb in zip(points, points[1:]):
        route += lines.get((pa, pb), [pa, pb])[1:]

    cols = round((x1 - x0) / sx)
    rows = round((y1 - y0) / sy)
    figure = {
        "license": "ODbL-1.0",
        "attribution": "© OpenStreetMap contributors, Overture Maps Foundation",
        "width": round((x1 - x0) * kx, 1),
        "height": round(height, 1),
        "left": LEFT,
        "top": round(top, 1),
        "cols": cols,
        "rows": rows,
        "read": [[round(v, 1) for v in (*at(b[0], b[3]), (b[2] - b[0]) * kx, (b[3] - b[1]) * k)] for b in boxes],
        # The hierarchy's cells: a place whose vertices are all in the core
        # has none, and is not counted.
        "cells": sum(1 for name in found["cells"] if within(cell_box(name), (x0, y0, x1, y1))),
        "rounds": found["rounds"],
        "streets": path(streets),
        "mains": path(mains),
        "route": path([route]),
        "ends": [[round(v, 1) for v in at(*p)] for p in (points[0], points[-1])],
    }
    pathlib.Path(args.out).write_text(json.dumps(figure, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(f"{args.out}: {len(read)} cells of {figure['cells']} read in {found['rounds']} rounds, "
          f"{len(streets)} streets, {len(mains)} main roads, {pathlib.Path(args.out).stat().st_size // 1024} KB")


def moves(points):
    """The steps between points in half units, as numbers of units."""
    return [f"{v / 2:g}" for a, b in zip(points, points[1:]) for v in (b[0] - a[0], b[1] - a[1])]


def numbers(texts):
    """Numbers as short as SVG takes them: no leading zero, and a space only
    where the next would otherwise run into the one before."""
    out = ""
    prev = ""
    for text in texts:
        text = re.sub(r"^(-?)0\.", r"\1.", text)
        if prev and not (text[0] == "-" or (text[0] == "." and "." in prev)):
            out += " "
        out += text
        prev = text
    return out


def within(box, window):
    """Whether a cell's centre is inside the window."""
    x, y = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    return window[0] <= x <= window[2] and window[1] <= y <= window[3]


def cell_box(name):
    """A cell's bounds: lon, lat of its south-west corner, then its north-east."""
    lo, hi = [-180.0, -90.0], [180.0, 90.0]
    even = True
    for ch in name:
        v = "0123456789bcdefghjkmnpqrstuvwxyz".index(ch)
        for bit in range(4, -1, -1):
            axis = 0 if even else 1
            mid = (lo[axis] + hi[axis]) / 2
            if v >> bit & 1:
                lo[axis] = mid
            else:
                hi[axis] = mid
            even = not even
    return lo[0], lo[1], hi[0], hi[1]


if __name__ == "__main__":
    main()
