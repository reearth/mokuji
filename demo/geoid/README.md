# A geoid height, a tile at a time

Turning a height from GNSS into an elevation takes the geoid height at that
point: one number, interpolated from a grid of 3.4 million. GSI (国土地理院)
publishes the grid, and a library that answers from it usually holds all of it.
[japan-geoid-go](https://github.com/eukarya-inc/japan-geoid-go) embeds it in the
binary, 3.78 MB for ジオイド2024 with the sea included. A page asking for one
point would download all of it.

Cut the grid into tiles, and make each tile a document and a payload block. A
point gives its tile by arithmetic, and the tile's document ID by arithmetic
again. The payload is then read by that ID, with no dictionary lookup on the
way. One point costs one range read of a few kilobytes.

```sh
./fetch-grids.sh
python3 tiles.py grids/JPGEO2024.bin.gz geoid2024.mokuji
python3 tiles.py grids/JPGEO2024+Hrefconv2024.bin.gz geoid2024-hrefconv.mokuji
python3 tiles.py grids/gsigeo2011_ver2_2.bin.gz geoid2011.mokuji
(cd ../../js && npm run build)
node height.mjs
node height.mjs 138.2839817085188 37.12378643088312
```

The grids are GSI's, as japan-geoid-go embeds them, fetched from one commit of
that repository (`fetch-grids.sh`). Each file records its grid as a source
(`SPEC.md` §6) and shows 国土地理院 as its attribution. Use of the models is
governed by GSI's terms, not by this repository's licence.

| Grid | |
|---|---|
| ジオイド2024 | 1601 × 2101 points, 1.5′ × 1′, 120–160°E, 15–50°N, sea included |
| ジオイド2024 + 基準面補正パラメータ | the same points, with the correction for an island's own mean sea level added; land only |
| 日本のジオイド2011 (Ver.2.2) | 1201 × 1801 points, 1.5′ × 1′, 120–150°E, 20–50°N; land only |

`height.mjs` checks each file against the whole grid held in memory. It
decodes every tile and compares it with the grid point by point. Then it
interpolates 2,000 random points, plus 1,001 on grid lines and on the grid's
east and north edges, the way japan-geoid-go's `GetHeight` does. Every value is
the same number. The cost is of the random points, each read on its own, with
nothing held from the point before. KB is a thousand bytes:

| File | Size | Published | Open | A point with a value, p50 | max | Points without one | Tiles checked | Points checked |
|---|---|---|---|---|---|---|---|---|
| geoid2024.mokuji | 3554.5 KB | 3778.8 KB | 1 read, 55.5 KB | 1 read, 4.2 KB | 1 read, 6.8 KB | 0 of 2000 | 858 of 858 | 3001 of 3001 |
| geoid2024-hrefconv.mokuji | 317.9 KB | 396.3 KB | 1 read, 16.4 KB | 1 read, 4.9 KB | 1 read, 6.8 KB | 1859 of 2000, 5 B p50 | 858 of 858 | 3001 of 3001 |
| geoid2011.mokuji | 240.3 KB | 294.8 KB | 1 read, 16.4 KB | 1 read, 5.1 KB | 1 read, 6.4 KB | 1838 of 2000, 5 B p50 | 551 of 551 | 3001 of 3001 |

Every file is 6–20% smaller than the grid as published. The readers hand back
payload as text, so each tile is base64, which costs 8–12% (`tools/README.md`).
The published files store every residual as a fixed `int32` before gzip. A
varint stores a small residual in a byte or two, which more than pays the base64
back.

## What this demonstrates

**A point is one read, without the dictionary.** Tiles of 64 points a side
overlap their neighbours by a row and a column. The four grid points a value is
interpolated from are always in one tile, whichever cell the point falls in,
so a point reads one tile even on a tile's edge. The overlap adds a row and a
column to each tile, which costs 3%.

**Tiling costs little.** A tile is compressed on its own, so its first row
and column are predicted from nothing. At 64 points a side that costs up to 4%
against the same grid compressed whole, and under 1% from 128
(`tools/README.md`, `grid-tiles.py`). A land-only grid pays it back: a tile of
open sea is a document with no term and no payload, and reading it costs 5
bytes. What the files here pay beyond tiling is the overlap and base64, below.

**The dictionary finds nothing a reader cannot compute.** Each tile with data
has a term, `r<row>c<col>`, for a reader that would rather look one up. The
numbers in it are zero-padded for a reason. When every tile has data, the
corpus is a dictionary, one term to a document, and `mokuji build` numbers a
dictionary's documents in term order. Unpadded, `r9c20` sorts after `r32c13`,
and the document a reader computes is the wrong tile. The first build of this
demo had that bug, and checking points against the grid caught it.

## Where it stops

**Over HTTP, opening reads up to 262 KB.** A reader opens a file with one request,
guessing how large the resident set is, which here is about 8 KB: the metadata,
and the offsets of 858 payload blocks. Where it knows the file's length, as
`height.mjs` does from a local file, it asks for a 64th of it, at least 16 KiB,
which is the Open column above. A URL says its length only in the first
response, so a page asks for 256 KiB. That is 262 KB once for
`geoid2024.mokuji`, against 3.78 MB for the whole grid. A file smaller than
that, like `geoid2011.mokuji`, is read whole on open, and tiling buys a page
nothing until a reader knows the length sooner.

**The readers hand back payload as text.** A tile is binary, so it travels as
base64 and costs 8–12% more than it would as bytes. A reader that returned
opaque payload as bytes would save that. The other demos that store binary,
`demo/vector` among them, pay the same cost.

**The grid's numbers ride in `attrs`.** Origin, spacing, tile size, scale, the
value for no data, and the encoding inside a tile are this demo's convention.
They are written with `--meta` and checked by `height.mjs`, as the vector demo
does. Writing them down once for every gridded file is the `grid-tiles`
candidate in `PROFILES.md`.
