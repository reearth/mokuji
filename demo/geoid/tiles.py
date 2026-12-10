#!/usr/bin/env python3
"""Cut a geoid grid into tiles, a tile a document, and build the file.

    python3 tiles.py grids/JPGEO2024.bin.gz geoid2024.mokuji --tile 64

The grid is japan-geoid-go's (fetch-grids.sh). Tile (row r, column c) is the
points from row r·T to r·T + T and column c·T to c·T + T, both ends included:
one row and one column more than its share, so that the four points a value is
interpolated from are always in one tile, whichever cell it falls in. Its
document ID is r · ceil(x_num / T) + c, so a reader goes from a point to the
document by arithmetic and reads the payload by that ID, without the
dictionary. The dictionary holds a term for each tile with data, `r<row>c<col>`
with both numbers zero-padded to one width, for a reader that would rather look
a tile up. The padding is what keeps the IDs: a grid with data in every tile is
a dictionary, one term a document, and `mokuji build` numbers a dictionary's
documents in term order (`SPEC.md` §5.3.4), where `r9c20` would come after
`r32c13`.

A tile's payload is its points, row by row from the south-west, each as the
difference from left + up − upper-left (9990000 off the tile), zigzag varints,
then base64: the readers hand payload back as text (see README.md). A tile with
no data has no payload and no term.

The grid's numbers ride in `attrs` (`--meta`), as the vector demo's do, until
the `grid-tiles` candidate in PROFILES.md is settled.
"""

import argparse
import base64
import gzip
import pathlib
import struct
import subprocess
import sys

HERE = pathlib.Path(__file__).resolve().parent
NODATA = 9990000


def load(path):
    """The grid's header and points, south row first, as japan-geoid-go's
    FromBinary reads them."""
    with gzip.open(path) as f:
        raw = f.read()
    xn, yn, xd, yd = struct.unpack_from("<4H", raw, 0)
    xmin, ymin = struct.unpack_from("<2f", raw, 8)
    diffs = struct.unpack_from(f"<{xn * yn}i", raw, 28)
    pts = [0] * (xn * yn)
    left = upper_left = NODATA
    for pos in range(xn * yn):
        up = pts[pos - xn] if pos >= xn else NODATA
        cur = left + up - upper_left + diffs[pos]
        pts[pos] = cur
        left, upper_left = cur, up
    return {"x-num": xn, "y-num": yn, "x-denom": xd, "y-denom": yd, "x-min": xmin, "y-min": ymin}, pts


def varint(out, v):
    while v >= 0x80:
        out.append((v & 0x7F) | 0x80)
        v >>= 7
    out.append(v)


def encode(rows):
    """A tile's points, predicted planar inside the tile, as zigzag varints."""
    out = bytearray()
    for y, row in enumerate(rows):
        for x, v in enumerate(row):
            left = row[x - 1] if x else NODATA
            up = rows[y - 1][x] if y else NODATA
            upper_left = rows[y - 1][x - 1] if x and y else NODATA
            d = v - (left + up - upper_left)
            varint(out, (d << 1) ^ (d >> 63))
    return bytes(out)


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("grid", help="a japan-geoid-go .bin.gz")
    p.add_argument("out", help="the .mokuji to write")
    p.add_argument("--tile", type=int, default=64, help="points a side, before the overlap (default 64)")
    p.add_argument("--attribution", default="国土地理院", help="what to show alongside a value")
    p.add_argument("--mokuji", default="mokuji", help="the mokuji command")
    a = p.parse_args()

    info, pts = load(a.grid)
    xn, yn, T = info["x-num"], info["y-num"], a.tile
    across, down = -(-xn // T), -(-yn // T)
    width = len(str(max(across, down) - 1))
    # Kept beside the file: the build records the corpus as a source, by its
    # path and hash, and `mokuji verify` reads it again.
    corpus = pathlib.Path(a.out).with_suffix(".tsv")
    if corpus == pathlib.Path(a.out):
        p.error("the output would overwrite its own corpus; name it .mokuji")
    kept = 0
    with corpus.open("w", encoding="ascii") as f:
        for r in range(down):
            for c in range(across):
                rows = [pts[y * xn + c * T : y * xn + min(c * T + T + 1, xn)] for y in range(r * T, min(r * T + T + 1, yn))]
                if all(v == NODATA for row in rows for v in row):
                    f.write("\t\n")  # a document with no term and no payload
                    continue
                kept += 1
                f.write(f"r{r:0{width}}c{c:0{width}}\t{base64.b64encode(encode(rows)).decode()}\n")

    provenance = subprocess.run(
        [sys.executable, str(HERE.parent / "provenance.py"), "args", a.grid], capture_output=True, text=True, check=True
    ).stdout.split()
    meta = {
        "index": "grid-tiles",
        **{k: repr(float(v)) if isinstance(v, float) else str(v) for k, v in info.items()},
        "tile": str(T),
        "overlap": "1",
        "scale": "-4",
        "nodata": str(NODATA),
        "encoding": "planar-zigzag-varint-base64",
    }
    subprocess.run(
        [a.mokuji, "build", str(corpus), a.out, "--docs-per-payload-block", "1", "--no-freqs", "--no-doc-lengths",
         "--attribution", a.attribution, *provenance, *(x for k, v in meta.items() for x in ("--meta", f"{k}={v}"))],
        check=True,
    )
    size = pathlib.Path(a.out).stat().st_size
    print(f"{a.out}: {xn} x {yn} points, {across} x {down} tiles of {T}, {kept} with data, {size:,} B", file=sys.stderr)


if __name__ == "__main__":
    main()
