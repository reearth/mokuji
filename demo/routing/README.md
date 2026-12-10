# Routing, a cell at a time

A road network is not text and a route is not a search, but a route can be
found in a concordance anyway, read a range at a time like everything else
here.

Cut the graph into geohash cells. A cell is a term, and its one document holds
the cell's vertices and every edge leaving one of them. Name a vertex by its cell's
**document ID** and its place in the cell, `doc × 65536 + place`. An edge into
another cell then says which document to read next, and the payload is read by
that ID, with no dictionary lookup on the way. The dictionary is asked only
once, for the cells around the two points. After that, a route reads the cells
its search reaches and no others.

```sh
./fetch-roads.sh
python3 graph.py segments.jsonl --out roads.tsv
mokuji build roads.tsv roads.mokuji --tokenizer space-split \
    --docs-per-payload-block 1 --no-freqs --no-doc-lengths \
    --meta cell-precision=6 --meta main-cell-precision=5 --meta place-bits=16 \
    --license ODbL-1.0 --attribution "© OpenStreetMap contributors, Overture Maps Foundation" \
    $(python3 ../provenance.py args segments.jsonl)
python3 ch.py segments.jsonl roads.mokuji roads-ch.mokuji
python3 route.py roads.mokuji --table --ch roads-ch.mokuji
python3 route.py roads.mokuji 139.6123 35.7881 139.7209 35.7778 --ch roads-ch.mokuji
```

The roads are Overture Maps' (release 2026-11-18.0), in a 19 × 17 km box
around 和光市, from 志木 in the north-west to 練馬 and 赤羽 in the south and
east. `fetch-roads.sh` reads them from the release with DuckDB, about a
minute. Only the classes of road a car takes are kept, without service
roads. A vertex is a connector, where segments meet, and an edge is a
segment's stretch between two of them, driven one way: a road open both
ways is two edges. A one-way street, and each side of a divided motorway,
is one, read from Overture's access restrictions much as Re:Earth
Whereabouts' drive-route prototype reads them (`graph.py`, `closed`). Only the largest piece in which every
vertex can be driven to from every other is kept. Turns are free (see
below).

Overture has a speed limit for one street in twenty here, and a limit is
not how fast a town moves anyway. So a road is as fast as its class, a guess
at a town's traffic:

| Class | km/h | |
|---|---|---|
| motorway | 80 | main roads |
| trunk | 50 | main roads |
| primary | 40 | main roads |
| secondary | 35 | main roads |
| tertiary | 25 | |
| residential, unclassified | 15 | |
| living_street | 10 | |

The roads are derived from OpenStreetMap and published under ODbL 1.0, so
the index says so (`--license`, `--attribution`), and records the release
it was built from (`--source`).

`route.py` reads the same segments to check its routes. Routes without
levels must equal Dijkstra's over the whole graph in memory, and the route
with levels is compared against them.

| | |
|---|---|
| Vertices | 120,264 |
| Edges | 277,056, one a direction |
| Cells | 577 of streets (precision 6), and 29 of main roads only (precision 5) |
| Index | 2.4 MB |

`route.py` is A\*. Its bound is the straight line at the fastest speed. When
an edge that would improve on the best time known leads into a cell not read
yet, that cell is read. A *round* is the reads made at once: over a network,
waiting costs rounds × the round trip. The routes run between stations.

| Route | Straight line | Quickest | Cells only: rounds, cells, KB | With the ring | With levels | Levels and the ring | Levels' route | Hierarchy: rounds (searching), cells, KB |
|---|---|---|---|---|---|---|---|---|
| 和光市 → 成増 | 2.1 km | 4.6 min | 3, 19, 86 | 3, 22, 92 | 3, 19, 86 | 3, 22, 92 | 4.6 min | 1 (1), 17, 228 |
| 和光市 → 朝霞台 | 3.7 km | 10.4 min | 71, 90, 313 | 32, 112, 388 | 26, 43, 248 | 16, 50, 266 | 10.4 min | 2 (1), 19, 219 |
| 和光市 → 志木 | 6.1 km | 12.2 min | 101, 120, 405 | 43, 140, 487 | 24, 41, 259 | 16, 51, 290 | 12.2 min | 3 (1), 24, 249 |
| 和光市 → 練馬 | 6.8 km | 13.0 min | 107, 127, 594 | 46, 149, 681 | 28, 45, 307 | 17, 57, 364 | 13.0 min (+0.1%) | 4 (1), 26, 319 |
| 和光市 → 赤羽 | 9.9 km | 18.4 min | 247, 267, 1113 | 92, 290, 1221 | 33, 50, 341 | 22, 64, 387 | 18.4 min | 4 (1), 27, 283 |
| 志木 → 赤羽 | 14.2 km | 24.0 min | 331, 353, 1244 | 112, 374, 1327 | 37, 54, 374 | 27, 62, 405 | 24.0 min | 6 (1), 35, 300 |

The hierarchy's columns are of `roads-ch.mokuji` alone (see Contraction
hierarchies below), and its route is the quickest on all six.

Opening the file reads 256 KB more, in 2 reads: the Python reader's first
read of 256 KiB, then the dictionary, which is a few hundred bytes here.

The landing page searches the hierarchy live, on its map, and draws the
first route's search in its list of examples. After a rebuild,
give it both:

```sh
cp roads-ch.mokuji ../../site/roads-ch.mokuji
python3 figure.py roads.mokuji roads-ch.mokuji ../../site/routing.json
```

The page's search is `route.py --ch` in JavaScript (`site/app.js`,
`Hierarchy`); a change to one is a change to both.

## What this demonstrates

**A short route is a handful of reads.** From 和光市 to 成増, the first
round has the cells around both ends, and the search finds most of what it
needs in them: 3 rounds.

**Rounds grow with the area A\* explores, not with the length of the route.**
The bound is the straight line at 80 km/h, the motorway's, while most edges
are streets at 15. So A\* spreads out sideways, a cell at a time. From 志木
to 赤羽 it reads 353 of the 577 cells, in 331 rounds.

**The ring halves the rounds past a few kilometres.** Reading the cells
around the one the search is in, in the same round, takes 331 rounds down
to 112, for a few more cells (374 against 353, 1,327 KB against 1,244).
It is still a round for each step the frontier takes.

**Levels change the shape of the answer.** With `--levels`, the search takes
streets only within 1.5 km of either end. Further out it takes only the main
roads, from documents of their own: cells 32 times the area, holding only
the main roads' vertices. From 志木 to 赤羽, that is 37 rounds and 374 KB,
against 331 rounds and 1,244 KB. With the ring near the ends as well, 27
rounds and 405 KB. Of the 37 rounds with levels, 18 read street cells near
the ends one at a time, and the ring takes those to 8. The other 19 read the
main roads' cells, one a round as the search crosses into each, and the ring
does not touch them.

On five of these six routes, the route with levels is as quick as the
quickest; from 和光市 to 練馬 it is 0.1% slower. Where a street far from
both ends would save time, the route with levels does not take it. Over 60
pairs of points drawn at random in the box (`route.py --sample 60`), with
the ring, 47 routes are the quickest, 2 are up to 1% slower, 7 up to 10%,
and 4 more, up to 41%.
One-way streets make it worse: a main road divided in two is one-way each
side, and turning round on it takes a street, which further out means
driving on to the next junction of main roads and back.

The levels share one file and one numbering with the streets. A main road's
vertex keeps its street key, and its street cell says what its main-road key
is (`m`). A main-road edge names the far end's key in both. Going up a level,
and back down near the end, is a lookup in a payload already read.

## Contraction hierarchies

Levels leave a round for each main-road cell the search crosses, and a
route that misses a street far from both ends. `ch.py` writes a second
file, `roads-ch.mokuji` (3.1 MB), that has neither problem, in about 20 s:

- **Contraction.** The vertices are taken out one at a time, least
  important first (the shortcuts it would add, less the edges it takes
  away, and how many of its neighbours have gone). Where a vertex lay on
  the only quickest way between two of its neighbours, a shortcut joins
  them, as quick. The edges a vertex has when it goes, all to vertices
  ranked above it, are its edges in the hierarchy. A shortcut is kept
  once, at whichever of its ends went first: 294,063 of them.
- **The core.** The last 2,000 vertices are not taken out. They and the
  12,726 edges between them, 12,693 of them shortcuts, are one document,
  `top`, of 123 KB, read whole.
- **The cells.** The other documents are roads.mokuji's 577 street cells,
  in its order, so a vertex has the same key in both. A cell holds its
  vertices' points, the edges up from each to a vertex ranked higher, and
  the edges down into each from one. A shortcut names its middle vertex.
- **Bound to roads.mokuji.** Its keys mean nothing against another build,
  so the file records roads.mokuji's digest (`bound`, SPEC.md §6.1), and
  `route.py` refuses the pair if they do not match.

The search reads only this file. The first round has the cells around both
ends, and `top`. Then two searches run upwards: from the start by the
edges up, and from the end by the edges down, backwards. Neither needs a
bound or a radius, and where they meet at the least time is the quickest
route. A vertex whose cell is not read waits, and when neither search can go
on, the cells of all those waiting are read in one round. Then each shortcut
on the route is unpacked into its two halves, both edges of its middle
vertex, a round for each depth of shortcuts.

On all six routes the searching is the first round alone: the cells
around the ends hold the climb up to the core. The rounds after it unpack
the route, and read the points along it, which only draws it: its time is
known when the searching ends. Over the 60 random pairs of points of
What this demonstrates (`route.py --sample 60 --ch roads-ch.mokuji`), all
60 routes are the quickest, in 1 to 8 rounds (median 4), of which the
searching is 1 to 3 (median 1), and 159 to 409 KB (median 288). The core costs bytes on a short
route: 228 KB from 和光市 to 成増, where the cells alone read 86.

The core's size is the trade. With 500 vertices, searching takes 2 or 3
rounds on the six routes, and the route up to 7. With 4,000, every route
reads about 100 KB more, and only 志木 → 赤羽 takes a round fewer.

## Where it stops

- **Speeds are guesses by class.** The routes are quickest by the table
  above, not by the roads' limits or their traffic.
- **The hierarchy's rounds are measured, not bounded.** A climb that
  leaves the cells around an end waits a round for each cell it enters,
  and unpacking takes a round for each depth of shortcuts. Here neither
  is more than a few; a larger area needs Re:Earth Whereabouts' answer
  below, unpack documents, and a core read whole grows with it.
- **Turns are free and allowed everywhere.** One-way streets are kept to,
  but a turn ban changes what a vertex is, a state of the search rather
  than a junction. Overture has them; the prototypes below keep to them;
  this demo does not. So a route may turn where a sign forbids it, or turn
  round at a junction.
- **The points snap to the nearest junction** in the 3 × 3 cells around
  each, whatever is between.

## At scale

This demo is a small version of what Re:Earth Whereabouts' prototypes do
for all of Japan. These are their measurements:

- **Driving**: Overture's roads.
  - The graph: 10.64 million vertices, 13.83 million edges, 313 MB, 380,863
    cells.
  - Three levels: streets within 3 km of either end, main roads within
    10 km, motorways everywhere.
  - Even so, 東京駅 → 博多駅 (1,090 km) takes 114 rounds.
- **A second file of contraction hierarchies** over the two lower levels.
  - The file:
    - 193 MB. Shortcut edges up and down a ranking of the vertices.
    - A core of 20,000 vertices, read whole.
    - Unpack documents of about 250 edges, read only for the path found.
  - The cost: 東京駅 → 博多駅 takes 8 rounds and 11.0 MB.
    - Over 17 drives across Japan, the rounds stay at 7 to 13 whatever the
      distance, for 7.7 to 12.3 MB a drive.
    - Each drive is within 0.67% of the quickest an exact router finds.
  - The hierarchy is bound to the drive file it was built against, by the
    drive file's digest (`bound`, SPEC.md §6.1). A reader refuses the pair
    if either was rebuilt alone.
- **Walking**: OpenStreetMap's paths.
  - The graph: 14.79 million vertices, 319 MB.
  - Precision 6 alone would be 485,045 cells, half of them with 6 vertices
    or fewer. So a precision-5 cell holding at most 2,000 vertices is one
    document instead: 76,643 documents.
  - A walk across a city (up to about 7 km) takes under a second at 50 ms a
    round trip, and about 1 MB.

What that scale taught, beyond this demo:

- **One document a payload block.** A block is read whole. Putting 4 or 16
  neighbouring cells in a block made drives read more, not less.
- **The payload offsets are the floor.** They are 8 bytes a block, read
  whole at opening: about 3 MB for the drive file's 380,863 cells, before
  any route. Coarser cells where the data is sparse are the workaround here.
  The format now lets a file hold the offsets in chunks instead, read as a
  route reaches them (SPEC.md §5.5.1a); this demo's files predate it.
- **Document IDs carry the graph.** Every edge names the document of its far
  end, so the dictionary is never in the loop. That is why `payload_span` by
  ID is the whole read path.
- **What only the answer needs goes in documents of its own.** That is a
  shortcut's children, and an edge's segment and points. The search reads
  only what it searches.
