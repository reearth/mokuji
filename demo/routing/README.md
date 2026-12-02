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
python3 graph.py --out roads.tsv
mokuji build roads.tsv roads.mokuji --tokenizer space-split \
    --docs-per-payload-block 1 --no-freqs --no-doc-lengths \
    --meta cell-precision=6 --meta main-cell-precision=5 --meta place-bits=16
python3 route.py roads.mokuji --table
python3 route.py roads.mokuji 139.605 35.605 139.70 35.70 --levels
```

The network is made up, so nothing needs downloading: a 16 km city of
160 × 160 junctions, nudged off the grid. Every tenth line is a main road
(50 km/h), with streets in between (20 km/h), and a fifth of the streets are
missing; only the largest connected piece is kept. `route.py` builds the same
city again from the seed. It checks that the routes without levels equal
Dijkstra's over the whole graph in memory, and compares the route with levels
against them.

| | |
|---|---|
| Vertices | 25,558 |
| Edges | 41,747 |
| Cells | 459 of streets (precision 6), and 20 of main roads only (precision 5) |
| Index | 695 KB |

`route.py` is A\*. Its bound is the straight line at the fastest speed. When
an edge that would improve on the best time known leads into a cell not read
yet, that cell is read. A *round* is the reads made at once: over a network,
waiting costs rounds × the round trip.

| Straight line | Quickest | Cells only: rounds, cells, KB | With the ring | With levels | Levels' route |
|---|---|---|---|---|---|
| 1.1 km | 3.3 min | 1, 12, 10 | 1, 12, 10 | 1, 12, 10 | 3.3 min |
| 2.2 km | 5.7 min | 3, 18, 17 | 3, 18, 17 | 4, 19, 27 | 5.7 min |
| 4.3 km | 9.5 min | 26, 43, 47 | 14, 43, 47 | 13, 30, 43 | 9.5 min |
| 8.6 km | 17.1 min | 93, 110, 130 | 46, 116, 138 | 18, 35, 70 | 17.1 min |
| 15.1 km | 27.0 min | 216, 233, 290 | 98, 233, 290 | 18, 35, 105 | 27.0 min |
| 21.6 km | 39.8 min | 445, 459, 572 | 205, 459, 572 | 30, 42, 124 | 39.8 min |

Opening the file reads 256 KB more, in 2 reads: the Python reader's first
read of 256 KiB, then the dictionary, which is a few hundred bytes here.

## What this demonstrates

**A short route is a handful of reads.** Within a couple of kilometres, the
first round has the cells around both ends, and the search finds what it
needs in them.

**Rounds grow with the area A\* explores, not with the length of the route.**
The bound is the straight line at 50 km/h, while most edges are streets at
20. So A\* spreads out sideways, a cell at a time. Across the city it reads
every cell, in 445 rounds.

**The ring halves the rounds past a few kilometres.** Reading the cells
around the one the search is in, in the same round, takes 445 rounds down
to 205, for a few more cells at most (116 against 110 at 8.6 km, 138 KB
against 130). Short routes do not reach past their first round, so it
changes nothing there. It is still a round for each step the frontier
takes.

**Levels change the shape of the answer.** With `--levels`, the search takes
streets only within 1.5 km of either end. Further out it takes only the main
roads, from documents of their own: cells 32 times the area, holding only
the main roads' vertices (a fifth of all). The bound is nearly exact there. Across the city, that is 30
rounds and 124 KB, against 445 rounds and 572 KB.

On this grid, the route with levels is as quick as the quickest. On a real
network it can be slower, where a street far from both ends would have saved
time.

The levels share one file and one numbering with the streets. A main road's
vertex keeps its street key, and its street cell says what its main-road key
is (`m`). A main-road edge names the far end's key in both. Going up a level,
and back down near the end, is a lookup in a payload already read.

## Where it stops

- **A made-up city is kind to levels.** Every tenth line is a main road, so
  one is always near. On a real network, the route with levels can be
  slower than the quickest, and a point can be far from any main road.
- **Nothing here bounds the rounds.** Levels make them fewer, but a longer
  route still takes more. The contraction hierarchies below make them
  nearly constant, and are too much for a demo.
- **Turns are free and allowed everywhere.** Turn bans and one-way streets
  change what a vertex is, a state of the search rather than a junction.
  The prototypes below keep to them; this demo does not.
- **The points snap to the nearest junction** in the 3 × 3 cells around
  each, whatever is between.

## At scale

This demo is a small, made-up version of what Re:Earth Whereabouts'
prototypes do with real data. These are their measurements for all of Japan:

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
