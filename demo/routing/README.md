# Routing, a cell at a time

A road network is not text and a route is not a search, but a route can be
found in a concordance anyway, read a range at a time like everything else
here.

Cut the graph into geohash cells. A cell is a term, and its one document holds
the cell's vertices and every edge leaving one of them. Name a vertex by its
cell's **document ID** and its place in the cell. An edge into another cell
then says which document to read next, and the payload is read by that ID,
with no dictionary lookup on the way. The dictionary is asked only once, for
the cells around the two points. After that, a route reads the cells its
search reaches and no others.

That layout is a profile, `graph-cells`, and contraction hierarchies over
it are another, `graph-ch` (PROFILES.md). The library writes and searches
both: this demo is `mokuji/routing` (js/README.md) on real roads.

```sh
./fetch-roads.sh
python3 graph.py segments.jsonl --out roads.json
(cd ../../js && npm run build)
node build.mjs roads.json roads.mokuji roads-ch.mokuji
node route.mjs
node route.mjs --sample 60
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

| Class | km/h | Level |
|---|---|---|
| motorway | 80 | 0, main roads |
| trunk | 50 | 0, main roads |
| primary | 40 | 0, main roads |
| secondary | 35 | 0, main roads |
| tertiary | 25 | 1 |
| residential, unclassified | 15 | 1 |
| living_street | 10 | 1 |

The roads are derived from OpenStreetMap and published under ODbL 1.0, so
both files say so (`license`, `attribution`), and record the release they
were built from (`sources`).

`route.mjs` reads `roads.json` again to check its routes. A route that
follows every level must equal Dijkstra's over the whole graph in memory,
and the route with levels is compared against it.

| | |
|---|---|
| Vertices | 120,264 |
| Edges | 277,056, one a direction; 22,465 of them on main roads |
| `roads.mokuji` | 2.3 MB: 29 cells of main roads (level 0, precision 5), 576 of the rest (level 1, precision 6) |
| `roads-ch.mokuji` | 12.1 MB, bound to `roads.mokuji`, written in about 10 s |

A search is A\*. Its bound is the straight line at the fastest speed. When
an edge that would improve on the best time known leads into a cell not read
yet, that cell is read. A *round* is the reads made at once: over a network,
waiting costs rounds × the round trip. The routes run between stations.

| Route | Straight line | Quickest | Cells only: rounds, cells, KB | With the ring | With levels | Levels and the ring | Levels' route | Hierarchy: rounds, cells, KB |
|---|---|---|---|---|---|---|---|---|
| 和光市 → 成増 | 2.1 km | 4.6 min | 2, 30, 242 | 2, 31, 242 | 2, 30, 242 | 2, 31, 242 | 4.6 min | 6, 18, 386 |
| 和光市 → 朝霞台 | 3.7 km | 10.4 min | 65, 91, 404 | 33, 117, 523 | 18, 44, 244 | 9, 51, 260 | 10.4 min | 7, 19, 437 |
| 和光市 → 志木 | 6.1 km | 12.2 min | 97, 126, 506 | 48, 147, 603 | 16, 45, 252 | 9, 57, 292 | 12.2 min | 6, 19, 490 |
| 和光市 → 練馬 | 6.8 km | 13.0 min | 98, 129, 699 | 49, 151, 811 | 19, 50, 326 | 9, 61, 376 | 13.0 min (+0.1%) | 7, 19, 528 |
| 和光市 → 赤羽 | 9.9 km | 18.4 min | 245, 277, 1221 | 121, 303, 1328 | 19, 51, 319 | 10, 63, 364 | 18.4 min | 7, 19, 478 |
| 志木 → 赤羽 | 14.2 km | 24.0 min | 336, 368, 1352 | 155, 389, 1442 | 22, 54, 322 | 15, 70, 376 | 24.0 min | 7, 19, 517 |

Opening a file costs one read more, not counted above: a 256th of the file,
and at least 16 KiB. That holds the table of contents and the dictionary as
well, which the routing readers hold. It is 16 KB for `roads.mokuji` and 46 KB
for `roads-ch.mokuji`.

The landing page searches the hierarchy live, on its map, and draws the
first route's search in its list of examples. After a rebuild, give it
both files and the figure:

```sh
cp roads.mokuji roads-ch.mokuji ../../site/
node route.mjs --figure search.json
python3 figure.py search.json ../../site/routing.json
```

The page's search is the library's, `RoutingHierarchy`, from the
`mokuji/routing` it serves.

## What this demonstrates

**A short route is a handful of reads.** From 和光市 to 成増, the first
round has the cells around both ends, and the search finds what it needs
in them: 2 rounds.

**Rounds grow with the area A\* explores, not with the length of the route.**
The bound is the straight line at 80 km/h, the motorway's, while most edges
are streets at 15. So A\* spreads out sideways, a cell at a time. From 志木
to 赤羽 it reads 368 of the 605 cells, in 336 rounds.

**The ring halves the rounds past a few kilometres.** Reading the cells
around the one the search is in, in the same round (`prefetch`), takes 336
rounds down to 155, for a few more cells. It is still a round for each step
the frontier takes.

**Levels change the shape of the answer.** With a radius for level 1, the
search takes streets only within 1.5 km of either end. Further out it takes
only the main roads, from cells of their own, 32 times the area, holding
only the main roads' vertices. From 志木 to 赤羽, that is 22 rounds and 322
KB, against 336 rounds and 1,352 KB; with the ring as well, 15 rounds.

On five of these six routes, the route with levels is as quick as the
quickest; from 和光市 to 練馬 it is 0.1% slower. Where a street far from
both ends would save time, the route with levels does not take it. Over 60
pairs of points drawn at random in the box (`route.mjs --sample 60`), with
the ring, 44 routes are the quickest, 3 are up to 1% slower, 11 up to 10%,
and 2 more, up to 14%. One-way streets make it worse: a main road divided
in two is one-way each side, and turning round on it takes a street, which
further out means driving on to the next junction of main roads and back.

The levels share one file and one numbering. A main road's vertex is in a
cell of each level, with a key in each, and each cell says what its
vertices' keys at the other level are (`u`). Going up a level, and back
down near the end, is a lookup in a payload already read.

## Contraction hierarchies

Levels leave a round for each main-road cell the search crosses, and a
route that misses a street far from both ends. `roads-ch.mokuji` has
neither problem. `writeHierarchy` writes it from the same roads, over both
levels:

- **Contraction.** The vertices are taken out one at a time, least
  important first (the shortcuts it would add, less the edges it takes
  away, and how many of its neighbours have gone). Where a vertex lay on
  the only quickest way between two of its neighbours, a shortcut joins
  them, as quick. A vertex keeps the edges it has when it goes, all to
  vertices ranked above it: 582,469 edges, 305,413 of them shortcuts.
- **The core.** The last 2,000 vertices are not taken out. They and the
  12,411 edges between them are one document, `top`, of 150 KB, read whole.
- **The cells.** The other vertices are in cells of precision 6, a document
  each, with their points, the edges up from each to a vertex ranked
  higher, and the edges down into each from one.
- **Unpack documents.** What an edge stands for, a shortcut's two halves or
  a road's own edge and its far end's point, is in documents of their own,
  a few hundred edges each, read only for the route found.
- **Bound to roads.mokuji.** Its vertices are named by roads.mokuji's keys,
  which mean nothing against another build, so the file records
  roads.mokuji's digest (`bound`, SPEC.md §6.1), and a reader refuses the
  pair if they do not match.

Over both levels, the hierarchy holds every vertex and its point, so the
search reads only this file. The first round has the cells around both
ends, and `top`, and the ends snap to the nearest vertex in them. Those
are geohash-6 cells, where roads.mokuji looks for main roads in geohash-5
ones, so far from any street an end may snap elsewhere than the plain
search's; where they hold no vertex at all, roads.mokuji snaps it. From the
cells around the goal, the search climbs the edges down into it, to know
where it may come down. Then one A\* runs forward from the start: up, across
the core, and down where the climb found. On all six routes the searching
is the first round alone. The rounds after it unpack the route, a round for
each depth of shortcuts, and give its points.

Over the 60 random pairs, all 60 routes are the quickest, in 5 to 12 rounds
(median 8) and 247 to 732 KB (median 515). The core costs bytes on a short
route: 386 KB from 和光市 to 成増, where the cells alone read 242.

The core's size is the trade. With 1,000 vertices, the six routes take 8
to 13 rounds for 335 to 478 KB; with 4,000, 5 to 7 rounds for 512 to 654
KB.

## Where it stops

- **Speeds are guesses by class.** The routes are quickest by the table
  above, not by the roads' limits or their traffic.
- **The hierarchy's rounds are measured, not bounded.** Unpacking takes a
  round for each depth of shortcuts on the route, and a climb that leaves
  the cells around an end waits a round for each cell it enters. A core
  read whole grows with the area.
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
  any route. Coarser cells where the data is sparse were the workaround
  there. The format now lets a file hold the offsets in chunks instead, read
  as a route reaches them (SPEC.md §5.5.1a), and the JS writer chunks them
  past 8,192 blocks; this demo's files, of 605 and 3,128, keep them whole.
- **Document IDs carry the graph.** Every edge names the document of its far
  end, so the dictionary is never in the loop. That is why `payload_span` by
  ID is the whole read path.
- **What only the answer needs goes in documents of its own.** That is a
  shortcut's children, and an edge's segment and points. The search reads
  only what it searches.
