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
with both numbers zero-padded to one width, so that the terms sort as the tiles
do, for a reader that would rather look a tile up.

A tile's payload is its points, row by row from the south-west, each as the
difference from left + up − upper-left (9990000 off the tile), as zigzag
varints: bytes, which the readers return as stored (`payloadBytes`). A tile
with no data has no payload and no term.

The file is written here, with the Python writer, rather than by `mokuji build`,
whose corpus is text. Its source is the grid, by hash, with where and when it
was fetched from `<grid>.source` (../provenance.py). The grid's numbers ride in
`attrs`, as the vector demo's do, until the `grid-tiles` candidate in
PROFILES.md is settled.
"""

import argparse
import gzip
import hashlib
import json
import pathlib
import struct
import sys

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "python"))

from mokuji import Builder, Metadata, Provenance, WriteOptions  # noqa: E402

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


def source(path):
    """The grid as a source: its hash, and where and when it was fetched, as
    `<grid>.source` records them."""
    sidecar = pathlib.Path(str(path) + ".source")
    record = json.loads(sidecar.read_text(encoding="utf-8")) if sidecar.exists() else {}
    return Provenance(
        content_hash="sha2-256:" + hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest(),
        uri=record.get("uri"),
        retrieved=record.get("retrieved"),
        modified=record.get("modified"),
    )


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("grid", help="a japan-geoid-go .bin.gz")
    p.add_argument("out", help="the .mokuji to write")
    p.add_argument("--tile", type=int, default=64, help="points a side, before the overlap (default 64)")
    p.add_argument("--attribution", default="国土地理院", help="what to show alongside a value")
    a = p.parse_args()

    info, pts = load(a.grid)
    xn, yn, T = info["x-num"], info["y-num"], a.tile
    across, down = -(-xn // T), -(-yn // T)
    width = len(str(max(across, down) - 1))
    options = WriteOptions(docs_per_payload_block=1, has_freqs=False)
    builder = Builder(options)
    kept = []
    for r in range(down):
        for c in range(across):
            rows = [pts[y * xn + c * T : y * xn + min(c * T + T + 1, xn)] for y in range(r * T, min(r * T + T + 1, yn))]
            if all(v == NODATA for row in rows for v in row):
                builder.add_document(b"")  # a document with no term and no payload
                continue
            kept.append((f"r{r:0{width}}c{c:0{width}}", builder.add_document(encode(rows))))
    for term, doc in kept:
        builder.add_posting(term, doc)

    attrs = {
        "index": "grid-tiles",
        **{k: repr(float(v)) if isinstance(v, float) else str(v) for k, v in info.items()},
        "tile": str(T),
        "overlap": "1",
        "scale": "-4",
        "nodata": str(NODATA),
        "encoding": "planar-zigzag-varint",
    }
    meta = Metadata(
        sources=[source(a.grid)],
        generator_name="demo/geoid/tiles.py",
        generator_version="1",
        generator_params={**options.params(), "tile": T},
        attrs=attrs,
        attribution=a.attribution,
    )
    pathlib.Path(a.out).write_bytes(builder.finish(meta.encode()))
    size = pathlib.Path(a.out).stat().st_size
    print(f"{a.out}: {xn} x {yn} points, {across} x {down} tiles of {T}, {len(kept)} with data, {size:,} B", file=sys.stderr)


if __name__ == "__main__":
    main()
