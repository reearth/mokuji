"""What cutting a regular grid into tiles would cost, measured on geoid models.

Reads the grids japan-geoid-go embeds (`*.bin.gz`: a 28-byte header, then one
little-endian int32 a point, each the difference from a prediction by the
points before it — left, up and upper-left, with "left" at the start of a row
being the last point of the row before — the whole file gzipped once). Each
grid is then written as tiles of T x T points, every tile one independently
deflated unit — what one payload block of a Mokuji file would be — with tiles
that hold no data left out and 8 bytes of offset counted for each tile kept.

  planar    each value the difference from left + up - upper-left inside the
            tile, 9990000 off it; zigzag varints
  overlap   the same, on tiles of T + 1 points a side, overlapping by a row
            and a column, as demo/geoid cuts them
  + demo    those, as demo/geoid stores them: base64, in a codec 0 block
  rowdelta  a row a document, each value the difference from the row above,
            as payload codec 1 writes it (SPEC.md §5.5.3); zigzag varints.
            Codec 1 holds one row length for the whole file, so the narrower
            rows of edge tiles would need padding, which is not counted: a
            lower bound

and, for comparison, the whole grid as one unit, planar, zigzag varints.

Needs numpy. Usage: python3 grid-tiles.py <grid.bin.gz>...
"""

import base64
import gzip
import struct
import sys
import zlib

import numpy as np

NODATA = 9990000
HEADER = 28  # x_num, y_num, x_denom, y_denom (u16); x_min, y_min (f32); ikind (u16); version (10 B)
SIZES = (32, 64, 128)


def load(path):
    with gzip.open(path) as f:
        raw = f.read()
    xn, yn = struct.unpack_from("<2H", raw, 0)
    diffs = np.frombuffer(raw, dtype="<i4", offset=HEADER, count=xn * yn).tolist()
    pts = [0] * (xn * yn)
    left = upper_left = NODATA
    for pos in range(xn * yn):  # undo the prediction, as japan-geoid-go's FromBinary does
        up = pts[pos - xn] if pos >= xn else NODATA
        cur = left + up - upper_left + diffs[pos]
        pts[pos] = cur
        left, upper_left = cur, up
    return np.array(pts, dtype=np.int64).reshape(yn, xn)


def zigzag(v):
    return (v << 1) ^ (v >> 63)


def varint(v):
    out = bytearray()
    while v >= 0x80:
        out.append((v & 0x7F) | 0x80)
        v >>= 7
    out.append(v)
    return bytes(out)


def varints(values):
    return b"".join(varint(v) for v in values.tolist())


def deflate(b):
    c = zlib.compressobj(9, zlib.DEFLATED, -15)
    return len(c.compress(b) + c.flush())


def planar(t):
    shifted = lambda dy, dx: np.pad(t, ((dy, 0), (dx, 0)), constant_values=NODATA)[: t.shape[0], : t.shape[1]]
    return (t - (shifted(0, 1) + shifted(1, 0) - shifted(1, 1))).ravel()


def rowdelta(t):
    d = t.copy()
    d[1:] = t[1:] - t[:-1]
    return d.ravel()


def unit(values):
    return deflate(varints(zigzag(values)))


def demo_block(t):
    """A codec 0 block of one entry (SPEC.md §5.5.2), as demo/geoid stores a tile."""
    text = base64.b64encode(varints(zigzag(planar(t))))
    return deflate(varint(1) + varint(len(text)) + text)


def tiles(g, T, extra):
    yn, xn = g.shape
    cut = [g[y : y + T + extra, x : x + T + extra] for y in range(0, yn, T) for x in range(0, xn, T)]
    return [t for t in cut if not (t == NODATA).all()]


def main(path):
    g = load(path)
    yn, xn = g.shape
    with open(path, "rb") as f:
        original = len(f.read())
    print(f"{path}: {xn} x {yn} points, {int((g != NODATA).sum()):,} with data")
    print(f"  as published          {original:>11,} B")
    whole = unit(planar(g))
    print(f"  whole grid, varints   {whole:>11,} B  {whole / original:.2f}x published")
    for T in SIZES:
        plain = tiles(g, T, 0)
        p = sum(unit(planar(t)) + 8 for t in plain)
        r = sum(unit(rowdelta(t)) + 8 for t in plain)
        overlapping = tiles(g, T, 1)
        o = sum(unit(planar(t)) + 8 for t in overlapping)
        d = sum(demo_block(t) + 8 for t in overlapping)
        print(
            f"  T = {T:3}, {len(plain):4} tiles  planar {p:>10,} B {p / whole:.2f}x"
            f"  | overlap {o:>10,} B {o / whole:.2f}x"
            f"  | + demo {d:>10,} B {d / whole:.2f}x"
            f"  | rowdelta {r:>10,} B {r / whole:.2f}x  (x whole)"
        )


if __name__ == "__main__":
    for p in sys.argv[1:]:
        main(p)
