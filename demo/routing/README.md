# Routing, a cell at a time

A road network is not text and a route is not a search, but a route can be
found in a concordance anyway, read a range at a time like everything else
here.

Cut the graph into geohash cells. A cell is a term, and its one document holds
the cell's vertices and every edge at one of them. Name a vertex by its cell's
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
python3 route.py roads.mokuji --table
python3 route.py roads.mokuji 139.6123 35.7881 139.7209 35.7778 --levels
```

The roads are Overture Maps' (release 2026-11-18.0), in a 19 × 17 km box
around 和光市, from 志木 in the north-west to 練馬 and 赤羽 in the south and
east. `fetch-roads.sh` reads them from the release with DuckDB, about a
minute. Only the classes of road a car takes are kept, without service
roads, and access restrictions are not read. A vertex is
a connector, where segments meet, and an edge is a segment's stretch between
two of them. Only the largest connected piece is kept. Turns are free and
both directions are open (see below).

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
| Vertices | 120,767 |
| Edges | 151,726 |
| Cells | 577 of streets (precision 6), and 29 of main roads only (precision 5) |
| Index | 2.6 MB |

`route.py` is A\*. Its bound is the straight line at the fastest speed. When
an edge that would improve on the best time known leads into a cell not read
yet, that cell is read. A *round* is the reads made at once: over a network,
waiting costs rounds × the round trip. The routes run between stations.

| Route | Straight line | Quickest | Cells only: rounds, cells, KB | With the ring | With levels | Levels' route |
|---|---|---|---|---|---|---|
| 和光市 → 成増 | 2.1 km | 4.5 min | 4, 20, 93 | 4, 27, 110 | 4, 20, 93 | 4.5 min |
| 和光市 → 朝霞台 | 3.7 km | 9.6 min | 65, 84, 305 | 31, 102, 369 | 26, 43, 264 | 9.6 min |
| 和光市 → 志木 | 6.1 km | 12.1 min | 107, 126, 449 | 45, 146, 520 | 26, 43, 283 | 12.1 min |
| 和光市 → 練馬 | 6.8 km | 12.6 min | 111, 130, 632 | 46, 154, 732 | 28, 45, 341 | 12.6 min |
| 和光市 → 赤羽 | 9.9 km | 18.3 min | 273, 293, 1298 | 101, 315, 1384 | 36, 53, 406 | 18.3 min |
| 志木 → 赤羽 | 14.2 km | 23.8 min | 333, 358, 1339 | 118, 381, 1419 | 38, 55, 421 | 23.8 min |

Opening the file reads 256 KB more, in 2 reads: the Python reader's first
read of 256 KiB, then the dictionary, which is a few hundred bytes here.

The landing page searches this file live, on its map, and draws the first
route's search in its list of examples. After a rebuild, give it both:

```sh
cp roads.mokuji ../../site/roads.mokuji
python3 figure.py roads.mokuji ../../site/routing.json
```

The page's search is `route.py --levels` in JavaScript (`site/app.js`,
`Roads`); a change to one is a change to both.

## What this demonstrates

**A short route is a handful of reads.** From 和光市 to 成増, the first
round has the cells around both ends, and the search finds most of what it
needs in them: 4 rounds.

**Rounds grow with the area A\* explores, not with the length of the route.**
The bound is the straight line at 80 km/h, the motorway's, while most edges
are streets at 15. So A\* spreads out sideways, a cell at a time. From 志木
to 赤羽 it reads 358 of the 577 cells, in 333 rounds.

**The ring halves the rounds past a few kilometres.** Reading the cells
around the one the search is in, in the same round, takes 333 rounds down
to 118, for a few more cells (381 against 358, 1,419 KB against 1,339).
It is still a round for each step the frontier takes.

**Levels change the shape of the answer.** With `--levels`, the search takes
streets only within 1.5 km of either end. Further out it takes only the main
roads, from documents of their own: cells 32 times the area, holding only
the main roads' vertices. From 志木 to 赤羽, that is 38 rounds and 421 KB,
against 333 rounds and 1,339 KB.

On these six routes, the route with levels is as quick as the quickest. It
need not be: where a street far from both ends would save time, the route
with levels does not take it.

The levels share one file and one numbering with the streets. A main road's
vertex keeps its street key, and its street cell says what its main-road key
is (`m`). A main-road edge names the far end's key in both. Going up a level,
and back down near the end, is a lookup in a payload already read.

## Where it stops

- **Speeds are guesses by class.** The routes are quickest by the table
  above, not by the roads' limits or their traffic.
- **Nothing here bounds the rounds.** Levels make them fewer, but a longer
  route still takes more. The contraction hierarchies below make them
  nearly constant, and are too much for a demo.
- **Turns are free and allowed everywhere, and every road goes both ways.**
  Turn bans and one-way streets change what a vertex is, a state of the
  search rather than a junction. Overture has them; the prototypes below
  keep to them; this demo does not.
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
  any route. Coarser cells where the data is sparse are the workaround here. A
  reader that fetched the offsets in chunks would make it unnecessary.
- **Document IDs carry the graph.** Every edge names the document of its far
  end, so the dictionary is never in the loop. That is why `payload_span` by
  ID is the whole read path.
- **What only the answer needs goes in documents of its own.** That is a
  shortcut's children, and an edge's segment and points. The search reads
  only what it searches.
