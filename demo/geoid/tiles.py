#!/usr/bin/env python3
"""Cut a geoid grid into tiles, a tile a document, and build the file.

    python3 tiles.py grids/JPGEO2024.bin.gz geoid2024.mokuji --tile 64
    python3 tiles.py grids/egm2008-2_5.tar.bz2 egm2008-2_5.mokuji --tile 128

The grid is japan-geoid-go's, or GeographicLib's EGM2008 (fetch-grids.sh).
Tile (row r, column c) is the
points from row r·T to r·T + T and column c·T to c·T + T, both ends included:
one row and one column more than its share, so that the four points a value is
interpolated from are always in one tile, whichever cell it falls in. Its
document ID is r · ceil(x_num / T) + c, so a reader goes from a point to the
document by arithmetic and reads the payload by that ID, without the
dictionary. The dictionary holds a term for each tile with data, `r<row>c<col>`
with both numbers zero-padded to one width, so that the terms sort as the tiles
do, for a reader that would rather look a tile up.

EGM2008 covers every longitude, so its columns wrap: the column after the last,
at 360°, is the first, and the last column of tiles takes it as its overlap.
The file says so with `wrap-x=1`. Its rows are turned to run from the south,
as the other grids' do, so that one reader reads both.

A tile's payload is its points, row by row from the south-west, each as the
difference from left + up − upper-left (9990000 off the tile), as zigzag
varints: bytes, which the readers return as stored (`payloadBytes`). A tile
with no data has no payload and no term.

The file is written here, with the Python writer, rather than by `mokuji build`,
whose corpus is text. Its source is the grid, by hash, with where and when it
was fetched from `<grid>.source` (../provenance.py). The file follows the
profile `x-grid-tiles`, private as every `x-` profile is (PROFILES.md), whose
parameters are the grid's numbers, until the `grid-tiles` candidate is
settled.
"""

import argparse
import array
import gzip
import hashlib
import json
import pathlib
import struct
import sys
import tarfile

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "python"))

from mokuji import Builder, Metadata, Provenance, WriteOptions  # noqa: E402

NODATA = 9990000
PROFILE = "x-grid-tiles"


def load(path):
    """The grid's attributes and points, south row first."""
    if str(path).endswith(".tar.bz2"):
        return load_pgm(path)
    return load_japan_geoid(path)


def load_japan_geoid(path):
    """A japan-geoid-go grid, as its FromBinary reads it. A value is in 0.1
    mm: `scale` -4."""
    with gzip.open(path) as f:
        raw = f.read()
    xn, yn, xd, yd = struct.unpack_from("<4H", raw, 0)
    xmin, ymin = struct.unpack_from("<2f", raw, 8)
    diffs = struct.unpack_from(f"<{xn * yn}i", raw, 28)
    pts = array.array("i", bytes(4 * xn * yn))
    left = upper_left = NODATA
    for pos in range(xn * yn):
        up = pts[pos - xn] if pos >= xn else NODATA
        cur = left + up - upper_left + diffs[pos]
        pts[pos] = cur
        left, upper_left = cur, up
    info = {"x-num": xn, "y-num": yn, "x-denom": xd, "y-denom": yd, "x-min": xmin, "y-min": ymin, "scale": -4}
    return info, pts


def load_pgm(path):
    """GeographicLib's PGM, from its tar archive. A value is
    `add-offset` + `scale-factor` × the stored integer, as the header's
    `Offset` and `Scale` say; the rows are turned to run from the south."""
    with tarfile.open(path, "r:bz2") as archive:
        member = next(m for m in archive.getmembers() if m.name.endswith(".pgm"))
        raw = archive.extractfile(member).read()
    pos, fields, comments = 0, [], {}
    while len(fields) < 4:
        end = raw.index(b"\n", pos)
        line = raw[pos:end].decode("ascii")
        pos = end + 1
        if line.startswith("#"):
            key, _, value = line[1:].strip().partition(" ")
            comments[key] = value.strip()
        else:
            fields += line.split()
    magic, w, h, top = fields
    if magic != "P5" or top != "65535" or comments.get("Origin") != "90N 0E":
        raise SystemExit(f"{path}: not a GeographicLib geoid PGM this reads")
    w, h = int(w), int(h)
    if 360 * (h - 1) != 180 * w:
        raise SystemExit(f"{path}: {w} x {h} is not a whole-Earth grid of square cells")
    rows = array.array("H", raw[pos : pos + 2 * w * h])
    if len(rows) != w * h:
        raise SystemExit(f"{path}: the grid is cut short")
    if sys.byteorder == "little":
        rows.byteswap()
    pts = array.array("i", bytes(4 * w * h))
    for y in range(h):
        north = (h - 1 - y) * w
        pts[y * w : (y + 1) * w] = array.array("i", rows[north : north + w])
    denom = w // 360
    info = {
        "x-num": w,
        "y-num": h,
        "x-denom": denom,
        "y-denom": denom,
        "x-min": 0.0,
        "y-min": -90.0,
        "wrap-x": 1,
        "scale-factor": comments["Scale"],
        "add-offset": comments["Offset"],
    }
    return info, pts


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
    p.add_argument("grid", help="a japan-geoid-go .bin.gz, or GeographicLib's egm2008-*.tar.bz2")
    p.add_argument("out", help="the .mokuji to write")
    p.add_argument("--tile", type=int, default=64, help="points a side, before the overlap (default 64)")
    p.add_argument(
        "--attribution", help="what to show alongside a value (default: 国土地理院, or 'NGA, EGM2008')"
    )
    a = p.parse_args()

    info, pts = load(a.grid)
    xn, yn, T = info["x-num"], info["y-num"], a.tile
    wrap = bool(info.get("wrap-x"))
    across, down = -(-xn // T), -(-yn // T)

    def cut(r, c):
        """Tile (r, c)'s rows, its overlap included: past the last column,
        the first, where the grid wraps."""
        x0, x1 = c * T, min(c * T + T + 1, xn + wrap)
        rows = []
        for y in range(r * T, min(r * T + T + 1, yn)):
            row = pts[y * xn + x0 : y * xn + min(x1, xn)]
            if x1 > xn:
                row = row + pts[y * xn : y * xn + 1]
            rows.append(row)
        return rows

    width = len(str(max(across, down) - 1))
    options = WriteOptions(docs_per_payload_block=1, has_freqs=False)
    builder = Builder(options)
    kept = []
    for r in range(down):
        for c in range(across):
            rows = cut(r, c)
            if all(v == NODATA for row in rows for v in row):
                builder.add_document(b"")  # a document with no term and no payload
                continue
            kept.append((f"r{r:0{width}}c{c:0{width}}", builder.add_document(encode(rows))))
    for term, doc in kept:
        builder.add_posting(term, doc)

    params = {
        **{k: repr(float(v)) if isinstance(v, float) else str(v) for k, v in info.items()},
        "tile": str(T),
        "overlap": "1",
        "nodata": str(NODATA),
        "encoding": "planar-zigzag-varint",
    }
    meta = Metadata(
        sources=[source(a.grid)],
        generator_name="demo/geoid/tiles.py",
        generator_version="1",
        generator_params={**options.params(), "tile": T},
        profile={"id": PROFILE, "params": params},
        attribution=a.attribution or ("NGA, EGM2008" if info.get("wrap-x") else "国土地理院"),
    )
    pathlib.Path(a.out).write_bytes(builder.finish(meta.encode()))
    size = pathlib.Path(a.out).stat().st_size
    print(f"{a.out}: {xn} x {yn} points, {across} x {down} tiles of {T}, {len(kept)} with data, {size:,} B", file=sys.stderr)


if __name__ == "__main__":
    main()
