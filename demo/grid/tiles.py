#!/usr/bin/env python3
"""Cut a grid into tiles, a tile a document, and build the file.

    python3 tiles.py grids/egm2008-2_5.tar.bz2 egm2008-2_5.mokuji --tile 128
    python3 tiles.py grids/mapterhorn fuji.mokuji --tile 32 --whole grids/fuji.i32

The grid is GeographicLib's EGM2008, the geoid of WGS84, or terrain round
Mt. Fuji from Mapterhorn's tiles (fetch-grids.sh). Tile (row r, column c) is
the points from row r·T to r·T + T and column c·T to c·T + T, both ends
included: one row and one column more than its share, so that the four points
a value is interpolated from are always in one tile, whichever cell it falls
in. Its document ID is r · ceil(x_num / T) + c, so a reader goes from a point
to the document by arithmetic and reads the payload by that ID, without the
dictionary. The dictionary holds a term for each tile with data,
`r<row>c<col>` with both numbers zero-padded to one width, so that the terms
sort as the tiles do, for a reader that would rather look a tile up.

EGM2008 covers every longitude, so its columns wrap: the column after the last,
at 360°, is the first, and the last column of tiles takes it as its overlap.
The file says so with `wrap-x=1`. Its rows are turned to run from the south,
as the profile has them.

Mapterhorn's tiles are Web Mercator images, so they are resampled here onto a
regular grid of longitude and latitude, a point every arcsecond, each
bilinear between the four pixel centres around it; heights are kept in
centimetres (`scale` -2). `--whole` writes that grid as it is, the integers
the file holds, for height.mjs to check the file against.

A tile's payload is its points, row by row from the south-west, each as the
difference from left + up − upper-left (9990000 off the tile), as zigzag
varints: bytes, which the readers return as stored (`payloadBytes`). A tile
with no data has no payload and no term.

The file is written here, with the Python writer, rather than by `mokuji build`,
whose corpus is text. Its sources are the files read, by hash, with where and
when each was fetched from `<file>.source` (../provenance.py). The file
follows the profile `x-grid-tiles`, private as every `x-` profile is
(PROFILES.md), whose parameters are the grid's numbers, until the `grid-tiles`
candidate is settled. `mokuji/grid` in the JavaScript library writes the same
documents, terms and parameters (`writeGrid`).
"""

import argparse
import array
import hashlib
import json
import math
import pathlib
import re
import subprocess
import sys
import tarfile

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "python"))

from mokuji import Builder, Metadata, Provenance, WriteOptions  # noqa: E402

NODATA = 9990000
PROFILE = "x-grid-tiles"


def load(path):
    """The grid's attributes, its points south row first, the files it was
    read from, and what to show alongside a value."""
    if pathlib.Path(path).is_dir():
        info, pts, files = load_terrain(path)
        return info, pts, files, TERRAIN_ATTRIBUTION
    if str(path).endswith(".tar.bz2"):
        info, pts = load_pgm(path)
        return info, pts, [path], "NGA, EGM2008"
    raise SystemExit(f"{path}: neither GeographicLib's egm2008-*.tar.bz2 nor a directory of Mapterhorn tiles")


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
    if 360 * (h - 1) != 180 * w or w % 360:
        raise SystemExit(f"{path}: {w} x {h} is not a whole-Earth grid of square cells, a whole number a degree")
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


# Mapterhorn's tiles, as fetch-grids.sh names them, and the points a degree
# the grid is resampled to: an arcsecond, 25 to 31 m at Fuji's latitude,
# where a pixel at zoom 12 is about 16 m across.
# No leading zeros, so that one tile has one name.
TERRAIN_TILE = re.compile(r"(0|[1-9]\d*)-(0|[1-9]\d*)-(0|[1-9]\d*)\.webp")
TERRAIN_PX = 512
# Mapterhorn, and the sources it draws on round Fuji: GSI's DEM, credited with
# the notice GSI's terms ask of a work made from it, and Copernicus GLO-30,
# its global base. Which of them a tile at zoom 12 was made from is not
# stated tile by tile (https://mapterhorn.com/attribution), so both are
# named; README.md gives them in full.
TERRAIN_ATTRIBUTION = (
    "Mapterhorn; 国土地理院の基盤地図情報（数値標高モデル）を加工して作成; "
    "Copernicus DEM GLO-30 where used, © DLR e.V. 2010-2014 and Airbus Defence and Space GmbH 2014-2018, "
    "provided under COPERNICUS by the European Union and ESA"
)
TERRAIN_DENOM = 3600


def load_terrain(directory):
    """Mapterhorn's Terrarium tiles, a rectangle of them at one zoom,
    resampled to a regular grid in longitude and latitude. A pixel is
    R × 256 + G + B / 256 − 32768 metres; a point of the grid is bilinear
    between the four pixel centres around it, in the tiles' Web Mercator
    pixels, rounded to a centimetre. Only points inside the pixel centres are
    kept, so that every point has four."""
    files = sorted(pathlib.Path(directory).glob("*.webp"))
    tiles = {}
    for f in files:
        m = TERRAIN_TILE.fullmatch(f.name)
        if not m:
            raise SystemExit(f"{f}: not named <z>-<x>-<y>.webp, without leading zeros")
        tiles[tuple(map(int, m.groups()))] = f
    zooms = {z for z, _, _ in tiles}
    if len(zooms) != 1:
        raise SystemExit(f"{directory}: the tiles are not all of one zoom")
    (z,) = zooms
    xs = sorted({x for _, x, _ in tiles})
    ys = sorted({y for _, _, y in tiles})
    x0, y0, across, down = xs[0], ys[0], xs[-1] - xs[0] + 1, ys[-1] - ys[0] + 1
    if len(tiles) != across * down:
        raise SystemExit(f"{directory}: the tiles are not a whole rectangle")
    P = TERRAIN_PX
    width, height = P * across, P * down
    px = [None] * height
    for i in range(across):
        for j in range(down):
            rgb = decode_webp(tiles[(z, x0 + i, y0 + j)])
            for r in range(P):
                row = px[j * P + r] = px[j * P + r] or [0.0] * width
                k = r * P * 3
                for c in range(P):
                    row[i * P + c] = rgb[k] * 256 + rgb[k + 1] + rgb[k + 2] / 256 - 32768
                    k += 3
    world = P * 2**z

    def lng(x):
        return x / world * 360 - 180

    def lat(y):
        return math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / world))))

    D = TERRAIN_DENOM
    west, east = lng(x0 * P + 0.5), lng(x0 * P + width - 0.5)
    north, south = lat(y0 * P + 0.5), lat(y0 * P + height - 0.5)
    gx0, gy0 = math.ceil(west * D), math.ceil(south * D)
    xn, yn = math.floor(east * D) - gx0 + 1, math.floor(north * D) - gy0 + 1
    pts = array.array("i", bytes(4 * xn * yn))
    columns = []
    for ix in range(xn):
        x = ((gx0 + ix) / D + 180) / 360 * world - x0 * P - 0.5
        c = int(x)
        columns.append((c, min(c + 1, width - 1), x - c))
    for iy in range(yn):
        phi = math.radians((gy0 + iy) / D)
        y = (1 - math.asinh(math.tan(phi)) / math.pi) / 2 * world - y0 * P - 0.5
        r = int(y)
        fy = y - r
        top, bottom = px[r], px[min(r + 1, height - 1)]
        base = iy * xn
        for ix, (c, c1, fx) in enumerate(columns):
            h = (top[c] * (1 - fx) * (1 - fy) + top[c1] * fx * (1 - fy)
                 + bottom[c] * (1 - fx) * fy + bottom[c1] * fx * fy)
            pts[base + ix] = round(h * 100)
    info = {
        "x-num": xn,
        "y-num": yn,
        "x-denom": D,
        "y-denom": D,
        "x-min": gx0 / D,
        "y-min": gy0 / D,
        "scale": -2,
    }
    return info, pts, files


def decode_webp(path):
    """A WebP image's pixels, RGB, row by row, by libwebp's `dwebp`, which
    the standard library has no counterpart of."""
    try:
        out = subprocess.run(["dwebp", "-quiet", "-ppm", "-o", "-", str(path)], check=True, capture_output=True).stdout
    except FileNotFoundError:
        raise SystemExit("dwebp is needed to read Mapterhorn's tiles: libwebp's tools, `brew install webp`")
    # A binary PPM: P6, width, height, 255, one whitespace, then the pixels.
    fields, pos = [], 0
    while len(fields) < 4:
        m = re.compile(rb"\s*(\S+)").match(out, pos)
        fields.append(m.group(1))
        pos = m.end()
    if fields != [b"P6", str(TERRAIN_PX).encode(), str(TERRAIN_PX).encode(), b"255"]:
        raise SystemExit(f"{path}: not a {TERRAIN_PX}-pixel RGB tile")
    pixels = out[pos + 1 :]
    if len(pixels) != TERRAIN_PX * TERRAIN_PX * 3:
        raise SystemExit(f"{path}: the image is cut short")
    return pixels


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
    """A file read as a source: its hash, and where and when it was fetched,
    as `<file>.source` records them."""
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
    p.add_argument("grid", help="GeographicLib's egm2008-*.tar.bz2, or a directory of Mapterhorn tiles")
    p.add_argument("out", help="the .mokuji to write")
    p.add_argument("--tile", type=int, default=64, help="points a side, before the overlap (default 64)")
    p.add_argument(
        "--attribution", help="what to show alongside a value (default: 'NGA, EGM2008', or Mapterhorn's and its sources')"
    )
    p.add_argument("--whole", help="also write the grid whole, little-endian int32s from the south, and <whole>.json")
    a = p.parse_args()

    info, pts, files, attribution = load(a.grid)
    if a.whole:
        # The integers the tiles hold, for a check that does not resample
        # again: as the machine holds them, made little-endian.
        whole = array.array("i", pts)
        if sys.byteorder == "big":
            whole.byteswap()
        pathlib.Path(a.whole).write_bytes(whole.tobytes())
        pathlib.Path(a.whole + ".json").write_text(json.dumps(info) + "\n", encoding="utf-8")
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
        sources=[source(f) for f in files],
        generator_name="demo/grid/tiles.py",
        generator_version="1",
        generator_params={**options.params(), "tile": T},
        profile={"id": PROFILE, "params": params},
        attribution=a.attribution or attribution,
    )
    pathlib.Path(a.out).write_bytes(builder.finish(meta.encode()))
    size = pathlib.Path(a.out).stat().st_size
    print(f"{a.out}: {xn} x {yn} points, {across} x {down} tiles of {T}, {len(kept)} with data, {size:,} B", file=sys.stderr)


if __name__ == "__main__":
    main()
