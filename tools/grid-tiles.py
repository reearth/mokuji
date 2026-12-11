"""What cutting a regular grid into tiles would cost, measured on demo/grid's grids.

Reads a grid as demo/grid/tiles.py's `--whole` writes it: little-endian int32s,
a row at a time from the south, and beside it `<grid>.json` giving `x-num`,
`y-num` and `wrap-x`. Each grid is then written as tiles of T x T points,
every tile one independently deflated unit — what one payload block of a
Mokuji file would be — with tiles that hold no data left out and 8 bytes of
offset counted for each tile kept.

  planar    each value the difference from left + up - upper-left inside the
            tile, 9990000 off it; zigzag varints
  overlap   the same, on tiles of T + 1 points a side, overlapping by a row
            and a column, as demo/grid cuts them (on a grid that wraps, the
            last column of tiles takes the first column as its overlap)
  + demo    those, as demo/grid stores them: in a codec 0 block, a length
            before each
  rowdelta  a row a document, each value the difference from the row above,
            as payload codec 1 writes it (SPEC.md §5.5.3); zigzag varints.
            Codec 1 holds one row length for the whole file, so the narrower
            rows of edge tiles would need padding, which is not counted: a
            lower bound

and, for comparison, the whole grid as one unit, planar, zigzag varints, and
the int32s as they are, deflated whole.

Needs numpy. Usage: python3 grid-tiles.py <grid.i32>...
"""

import json
import sys
import zlib

import numpy as np

NODATA = 9990000
SIZES = (32, 64, 128)


def load(path):
    with open(path + ".json", encoding="utf-8") as f:
        info = json.load(f)
    xn, yn = info["x-num"], info["y-num"]
    g = np.fromfile(path, dtype="<i4").astype(np.int64)
    if g.size != xn * yn:
        raise SystemExit(f"{path}: {g.size} values, not {xn} x {yn}")
    return g.reshape(yn, xn), str(info.get("wrap-x", 0)) == "1"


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
    """A codec 0 block of one entry (SPEC.md §5.5.2), as demo/grid stores a tile."""
    data = varints(zigzag(planar(t)))
    return deflate(varint(1) + varint(len(data)) + data)


def tiles(g, T, extra, wrap=False):
    yn, xn = g.shape
    # A grid that wraps lends its first column to the last tile's overlap.
    src = np.hstack([g, g[:, :1]]) if wrap and extra else g
    cut = [src[y : y + T + extra, x : x + T + extra] for y in range(0, yn, T) for x in range(0, xn, T)]
    return [t for t in cut if not (t == NODATA).all()]


def main(path):
    g, wrap = load(path)
    yn, xn = g.shape
    print(f"{path}: {xn} x {yn} points, {int((g != NODATA).sum()):,} with data")
    raw = deflate(g.astype("<i4").tobytes())
    print(f"  int32s, deflated      {raw:>11,} B")
    whole = unit(planar(g))
    print(f"  whole grid, varints   {whole:>11,} B  {whole / raw:.2f}x the int32s")
    for T in SIZES:
        plain = tiles(g, T, 0)
        p = sum(unit(planar(t)) + 8 for t in plain)
        r = sum(unit(rowdelta(t)) + 8 for t in plain)
        overlapping = tiles(g, T, 1, wrap)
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
