# A value on a grid, a tile at a time

Some questions are answered by one number read off a regular grid: the geoid
height at a point, which turns a height from GNSS into an elevation, or the
height of the ground. A library that answers them usually holds the whole
grid, and a page asking for one point would download all of it.

Cut the grid into tiles, and make each tile a document and a payload block. A
point gives its tile by arithmetic, and the tile's document ID by arithmetic
again. The payload is then read by that ID, with no dictionary lookup on the
way, so one point costs one range read of a few kilobytes. This demo does it
for two grids:

- EGM2008, the geoid of WGS84, at 2.5′: the whole Earth, 37 million points.
  The file is 14.8 MB, and a point is one read of about 7 KB, 12 KB at most.
- The ground round Mt. Fuji, from [Mapterhorn](https://mapterhorn.com)'s
  terrain tiles, resampled to a point every arcsecond: 949 × 774 points. The
  file is 1.13 MB, and a point is one read of 1.6 KB, 1.9 KB at most.

```sh
./fetch-grids.sh            # or ./fetch-grids.sh terrain, for Fuji alone
python3 tiles.py grids/egm2008-2_5.tar.bz2 egm2008-2_5.mokuji --tile 128
python3 tiles.py grids/mapterhorn fuji.mokuji --tile 32 --whole grids/fuji.i32
(cd ../../js && npm run build)
node height.mjs
node height.mjs 138.7274 35.3606
```

Reading Mapterhorn's tiles takes `dwebp`, from libwebp (`brew install
webp`). The files are read by the library's grid engine, `mokuji/grid`
(`js/README.md`), and written by `tiles.py` with the Python writer; the
engine's `writeGrid` writes the same documents, terms and parameters.

EGM2008 is NGA's, as GeographicLib distributes it, in 16 bits a point at a
step of 3 mm. The terrain is Mapterhorn's tiles at zoom 12, nine of them,
512 pixels a side in Web Mercator, each pixel a height in Terrarium's
encoding (`fetch-grids.sh`). Each file records what it was built from as its
sources (`SPEC.md` §6): the archive, or each of the nine tiles, by hash, with
where and when it was fetched. Use of the data is governed by NGA's terms, and
by Mapterhorn's and its sources', not by this repository's licence.

The terrain is credited to:

- **Mapterhorn** (<https://mapterhorn.com>).
- **国土交通省国土地理院**, 基盤地図情報 数値標高モデル
  (<https://service.gsi.go.jp/kiban/app/>), under 国土地理院コンテンツ利用規約.
  Mapterhorn's use of GSI's data is under
  測量法に基づく国土地理院長承認（使用）R 8JHs 131, as Mapterhorn lists it.
  A file built here is a work made from it: 国土地理院の基盤地図情報（数値標高モデル）を加工して作成.
- **Copernicus DEM GLO-30**, Mapterhorn's global base: DLR e.V. 2010-2014,
  Airbus Defence and Space GmbH 2014-2018, provided under COPERNICUS by the
  European Union and ESA.

Mapterhorn draws on GSI's models across Japan and on GLO-30 everywhere, and
does not say tile by tile which of them made a tile at zoom 12, so both are
credited (<https://mapterhorn.com/attribution>). The files' own `attribution`
says it shortly: `NGA, EGM2008`, and for the terrain `Mapterhorn;
国土地理院の基盤地図情報（数値標高モデル）を加工して作成; Copernicus DEM GLO-30
where used, © DLR e.V. 2010-2014 and Airbus Defence and Space GmbH
2014-2018, provided under COPERNICUS by the European Union and ESA`.

| Grid | |
|---|---|
| EGM2008 | 8640 × 4321 points, 2.5′ × 2.5′, every longitude, 90°S–90°N; a value is −108 m + 3 mm × the integer stored |
| Mt. Fuji | 949 × 774 points, 1″ × 1″, 138.604–138.867°E, 35.246–35.461°N; a value is the integer stored in centimetres |

Mapterhorn's tiles are not a grid of longitude and latitude, so `tiles.py`
makes one. Each point is bilinear between the four pixel centres around it,
in the tiles' Web Mercator pixels, rounded to a centimetre; only points inside
the outermost pixel centres are kept, so that every point has a value. A pixel
at zoom 12 is about 16 m across there, and an arcsecond about 31 m north to
south and 25 m east to west, so the grid is coarser than the tiles.

`height.mjs` reads each file with `mokuji/grid` and checks it against the
whole grid held in memory, interpolated apart from the engine. That
interpolation follows the engine's rules, its arithmetic, wrap and edges, so
the check is of the tiles, where they are placed, the parameters and the
decoding, and not of the rules themselves. For EGM2008
the whole grid is GeographicLib's PGM as published. For Fuji it is the grid
`tiles.py` resampled, which it writes whole with `--whole`: the check is of
the tiling, not of the resampling. `height.mjs` decodes every tile and
compares it with the grid point by point. Then it interpolates 2,000 random
points, plus 1,001 on grid lines and on the grid's east and north edges, the
way japan-geoid-go's `GetHeight` does; for EGM2008, 200 more across the seam at
360°, and every point a turn west and east too. Every value is the same
number. The cost is of the random points, each read on its own, with nothing
held from the point before. KB is a thousand bytes:

| File | Size | Published | Open | A point with a value, p50 | max | Points without one | Tiles checked | Points checked |
|---|---|---|---|---|---|---|---|---|
| egm2008-2_5.mokuji | 14777.4 KB | 34927.3 KB | 1 read, 57.7 KB | 1 read, 6.6 KB | 1 read, 11.8 KB | 0 of 2000 | 2312 of 2312 | 3201 of 3201 |
| fuji.mokuji | 1129.2 KB | 1088.0 KB | 1 read, 16.4 KB | 1 read, 1.6 KB | 1 read, 1.9 KB | 0 of 2000 | 750 of 750 | 3001 of 3001 |

EGM2008 is 58% smaller than GeographicLib's bzip2 archive of it, which stores
every value as a `u16`, with no prediction. A varint stores a small residual
in a byte or two, and a tile is stored as those bytes, which the reader
returns as they are (`payloadBytes`). The Fuji file is 4% larger than the nine
WebP tiles it was made from, which are lossless and predicted as well; it
holds a third as many points, over a smaller area. The same grid as int32 is
2.94 MB, and 1.80 MB gzipped.

The tile size is a choice between the file and a point. For Fuji:

| Tile | File | A point, p50 | max |
|---|---|---|---|
| 32 | 1.13 MB | 1.6 KB | 1.9 KB |
| 64 | 1.05 MB | 5.9 KB | 6.7 KB |
| 128 | 1.03 MB | 23.3 KB | 25.3 KB |

Terrain at an arcsecond is rough, and a point of it takes about a byte and a
half, so a tile's read grows with its points: 64 a side costs a point nearly
four times what 32 does, to save 7% of the file. Fuji is cut at 32. EGM2008
is smooth, and cut at 128: at 64 a side it would hold 9,180 payload offsets,
73 KB, to save a point 5 KB.

## What this demonstrates

**A point is one read, without the dictionary.** Tiles overlap their
neighbours by a row and a column. The four grid points a value is
interpolated from are always in one tile, whichever cell the point falls in,
so a point reads one tile even on a tile's edge. The overlap adds a row and a
column to each tile, which costs 3% at 64 points a side, on Fuji and on
EGM2008 alike (below).

**Tiling costs little on rough data.** A tile is compressed on its own, so its first row
and column are predicted from nothing, and the overlap stores a row and a
column twice. For Fuji, against the whole grid predicted the same way and
deflated at level 9 (1,009.7 KB; the int32s deflated whole are 1,800.5 KB), in
thousands of bytes:

| Tile | Tiles alone | With the overlap | The file's payload |
|---|---|---|---|
| 32 | 1,053.9 (+4.4%) | 1,116.9 (+10.6%) | 1,120.3 (+11.0%) |
| 64 | 1,015.8 (+0.6%) | 1,046.2 (+3.6%) | 1,047.1 (+3.7%) |
| 128 | 1,009.5 (0.0%) | 1,024.6 (+1.5%) | 1,024.9 (+1.5%) |

At 32 a side, the price of a point's 1.6 KB, the overlap costs more than the
tiling. A smooth grid pays more, because its prediction saves more: on
EGM2008, a residual a byte or less, `tools/grid-tiles.py` finds tiles cost
33% at 32 points a side, 16% at 64 and 8% at 128, plus 1.5% for the overlap
at 128, which is why it is cut at 128 (`tools/README.md`). A grid with no
data in places pays some back: a tile with no value is a document with no
term and no payload, and reading it costs a few bytes.

**The dictionary finds nothing a reader cannot compute.** Each tile with data
has a term, `r<row>c<col>`, for a reader that would rather look one up. The
numbers in it are zero-padded, so that the terms sort as the tiles do: unpadded,
`r9c20` sorts after `r32c13`.

**A grid round the Earth wraps.** EGM2008's columns run from 0° to a step
short of 360°, and the cell between them is the last column and the first. The
last column of tiles takes the first column of the grid as its overlap, and
the file says `wrap-x=1`, so a point anywhere in that cell still reads one
tile. GeographicLib's rows run from the north; `tiles.py` turns them to run
from the south, as the profile has them.

**Against a Cloud Optimized GeoTIFF, it is smaller, and a point reads one
tile.** The same EGM2008 grid as a COG, built by GDAL 3.13 with no overviews,
is 19.6 MB in blocks of 512 with ZSTD, and 23.1 MB in blocks of 256 with
DEFLATE, both with `PREDICTOR=2`, against 14.8 MB here. Most of the
difference is the prediction: TIFF predicts an integer from the point on its
left, and a tile here from left + up − upper-left. The same tiles predicted
from the left alone would take 21.3 MB, and a COG in blocks of 128, 24.2 MB.
`height.mjs` checks this file against the grid as it reads it, the way
`tiles.py` does; GDAL, reading the PGM by itself, gives the same height to a
micrometre at a dozen points, at negative longitudes and by the pole among
them (`gdallocationinfo -r bilinear`). It has no value in the cell across
360°, which a tile here holds. And a COG's tiles do not
overlap, so a point near a tile's edge reads two or four. A COG has what this
does not: a standard every GIS reads, a coordinate system, and overviews. For
showing the grid, or handing it to a tool, a COG is the answer; for asking
for the value at a point from a page, with one small library, this is.

**The file is written by the Python writer.** `mokuji build` reads a corpus of
text, so a tile would have to be text too. `tiles.py` writes the file itself,
with its sources by hash, and where and when each was fetched from the record
`fetch-grids.sh` leaves beside it.

## Where it stops

**Over a bare URL, opening reads up to 262 KB.** A reader opens a file with one
request, guessing how large the resident set is. Where it knows the file's
length, as `height.mjs` does from a local file, it asks for a 256th of it, at
least 16 KiB, which is the Open column above. A URL says its length only in the
first response, so a page asks for 256 KiB, unless it is told the length to
expect (`expectedLength`), as a collection's manifest tells it. For EGM2008
the 256th is 58 KB, where its resident set is 20 KB: the offsets of 2,312
tiles and the metadata. The Fuji file's resident set, the offsets of 750
tiles, fits in the first 16 KiB.

**Bilinear, not the cubic GeographicLib uses by default.** A tile holds the
four points around a cell and no more, so a value is interpolated from them.
GeographicLib's header for EGM2008 puts the error of bilinear interpolation
at 3 mm RMS and 135 mm at worst, and of its cubic at 1 mm and 31 mm. A cubic
reads twelve points around the cell, which would take tiles overlapping by two
more rows and columns.

**The terrain is resampled once already.** Mapterhorn's heights are in Web
Mercator pixels, and the file's in arcseconds; a value read from the file is
bilinear over points that are themselves bilinear over pixels. A grid in the
tiles' own pixels would avoid that, but the profile's grid is regular in
longitude and latitude, as a geoid's is.

**The profile is private.** Origin, spacing, tile size, scale, the value for
no data, and the encoding inside a tile are this demo's convention, the
parameters of a profile it calls `x-grid-tiles`: an `x-` profile is never
registered, so the name cannot be taken by one that means something else.
`mokuji/grid` refuses a file of any other profile, or of none. Writing them
down once for every gridded file is the `grid-tiles` candidate in
`PROFILES.md`.
