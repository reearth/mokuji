# Mokuji profile registry

**Version:** 0.1 (draft)
Licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

The specification says how a file is read; it does not say what the terms and
the payload mean (`SPEC.md` §1, §5.5). A file built for one kind of question —
which polygon holds a point, the next cell of a road network — depends on more
than that: on its terms being cells, on its payload holding rings, on numbers
only its builder knows. A *profile* writes those conventions down, once, under
an identifier, so that a file can say which it follows (`profile` in the
metadata, `SPEC.md` §6) and a reader written by someone else can answer the
same question from it.

## What a profile may and may not say

A profile says what the terms and the payload of a conforming file are, and
names the parameters a reader needs, which the file carries in
`profile.params`. It may require a tokenizer that leaves its terms as they are,
a payload codec, and how many documents a payload block holds.

It does not change how a file is read. A reader that does not know a profile
reads the file as any other: every section, bound and check in `SPEC.md`
applies unchanged, and a profile cannot relax one. What a profile adds is
meaning, and the questions that meaning makes possible.

A file follows at most one profile.

## Registering

An identifier is a lowercase ASCII string of letters, digits, and hyphens. An
entry defines the terms and the payload precisely enough that two
implementations given the same file answer its question the same way, names
every parameter with its CBOR type, and says what a reader does with a value it
does not expect. Identifiers are never redefined; a change in meaning is a new
identifier. As in `TOKENIZERS.md`, that rule binds from version 1.0.

Identifiers beginning `x-` are private and will never be registered here.

A profile whose question the core libraries answer — `locate` for
`geohash-cover` — is implemented in all four, with conformance cases. One read
by an engine is implemented where the engine is.

### What is registered

An identifier, once registered, is kept for good, so the registry takes few,
and only conventions that many files can share. An entry is registered when
it meets all of these:

- **It is named for the shape of its data and its question**, not for a
  product, a dataset or a publisher: `grid-tiles`, not `geoid-tiles`. Its
  description reads without naming the application it came from, which may be
  given as an example.
- **It is general.** Either it has been built for at least two kinds of data
  and read the same way for each, or its question is one that applications at
  large ask, such as which polygon holds a point or the route between two
  points. That a convention might serve elsewhere is not enough on its own.
- **It carries nothing only one use needs.** Its parameters are what a reader
  needs to answer its question. What one application wants beside that goes
  in `attrs`, or in a private profile.
- **No registered entry already answers it.** Where the question and the
  reading are the same, a difference is a parameter of that entry; a new
  identifier is for a new question or a new way of reading.
- **It has come up through the stages below.**

A convention starts under a private identifier (`x-`), in the files of the
application or demo that needs it. Once it is worth sharing, it is written
down under [Candidates](#candidates), with what is still open. It is
registered when nothing is open, when it meets the points above, and when it
is implemented, with conformance cases, as the paragraph before them says.

## Registered

### `geohash-cover`

Polygons, found by a point: reverse geocoding, which administrative area or
census block holds a coordinate (`demo/reverse`). Read by `locate` in each
library.

**Parameters.**

| Key | Type | Required | Meaning |
|---|---|---|---|
| `precisions` | array of uint | yes | The geohash lengths the file has cells at, each 1 to 12, ascending without repeats, at least one |
| `geometry` | text | yes | How rings are written: `delta-int-1e<n>`, `n` from 0 to 12, integers of 10<sup>−n</sup> degree |
| `fields` | array of text | no | Names for the parts of a label, in order, each once; at least one |

A reader ignores a parameter it does not know, so that a later revision of
this entry can add one. It treats one it cannot use — a precision out of range
or out of order, a `geometry` it does not know, `fields` that are not text —
as not given, and does not answer from the file without it; a caller can still
supply it.

**Terms.** A polygon's covering is a set of geohash cells, each of one of the
`precisions`, whose union contains the polygon; the polygon's document is
listed under each. A cell names every polygon it is in the covering of.

A cell is a geohash: bits that halve the longitude range [−180, 180] and the
latitude range [−90, 90] in turn, longitude first, a 1 for the upper half; a
value equal to the midpoint is in the upper half. Each five bits are one
character of `0123456789bcdefghjkmnpqrstuvwxyz`, most significant first, so a
cell's prefixes are the cells that contain it. Latitude 90 and longitude 180
fall in the last cell of their range.

The file may hold other terms — addresses, names — and its tokenizer has to
leave each cell as one term, unchanged, as `space-split` does.

**Payload.** UTF-8 text: a label, then optionally `|` and the polygon's rings.
A label holds no `|`. With `fields`, the label is its parts joined by U+001F,
named in order; a part missing at the end is empty, and one past the last name
is not named. Rings are separated by `;`. A ring is an even number of decimal
integers, each an optional sign and digits, separated by `,`: the first vertex
as longitude and latitude, then each vertex's difference from the one before,
in units of the `geometry` scale, without the closing vertex, which repeats
the first. A writer writes at least three vertices a ring. A payload without
`|` is a label with no rings, and contains no point. A payload otherwise not
in this form makes the question unanswerable, and a reader reports an error
rather than leave the polygon out.

**The question.** A reader looks up the point's cell at each of `precisions`,
takes the documents listed under any of them as candidates, reads their
payload, and keeps those that contain the point. The covering guarantees that
a polygon holding the point is among the candidates. It is a `k`-term query
with `k` the number of precisions, so `SPEC.md` §4 bounds it at `2k + m`
reads, `m` the payload blocks the candidates are in.

A point at longitude x, latitude y is in a polygon when a ray from it towards
increasing x crosses the polygon's edges, over all its rings, an odd number of
times (the even–odd rule). An edge from (x₁, y₁) to (x₂, y₂) is crossed when
exactly one of y₁ and y₂ is greater than y, and x is less than
x₁ + (y − y₁)(x₂ − x₁)/(y₂ − y₁). Implementations that follow this test to
the letter agree on points on a boundary too.

**Conformance.** The `cover` and `cover-attrs` fixtures and the `[[locate]]`
cases in `conformance/`.

**Older files.** Before this registry, files said the same in `attrs`, as
`geohash-precisions` (`5,6,7`), `geometry` and `payload-fields`
(comma-separated text). Until 1.0, a reader given a file with no `profile`
reads those keys as this profile's parameters, as they were read before: the
precisions need not be in order. A file with no profile and no
`geohash-precisions` is not read as this profile; a file with another profile
is not either, whatever its `attrs` say.

### `graph-cells`

A directed graph with costs, a road network most often, cut into geohash
cells, so that a search reads the part of the network it reaches and no more:
a route between two points (Re:Earth Whereabouts' `pipeline/drive-route`).
Read by the routing engine, `mokuji/routing` in TypeScript.

**Parameters.**

| Key | Type | Required | Meaning |
|---|---|---|---|
| `precisions` | array of uint | yes | The geohash length of each level's cells, each 1 to 12; one to ten levels |
| `coarse-precisions` | array of uint | no | The geohash length of each level's coarse cells, one for each of `precisions`, each 1 to that level's precision; a level's own precision where it has none. Without it, no level has any |
| `level-starts` | array of uint | yes | Each level's first document, one for each of `precisions`: 0 first, never decreasing |
| `local-bits` | uint | yes | The bits of a vertex key that number a vertex within its cell, 1 to 32 |
| `vertex-width` | uint | yes | Numbers a vertex takes in `n`, at least 2 |
| `edge-width` | uint | yes | Numbers an edge takes in `e`, at least 3 |
| `cost` | text | yes | The unit of an edge's cost: `ds`, tenths of a second, or `dm`, decimetres |
| `cost-per-km` | uint | no | A lower bound on the cost of a kilometre, as the crow flies, below |

A reader ignores a parameter it does not know, and does not search a file
whose parameters it cannot use: one missing or out of range, `level-starts`
not as long as `precisions`, `coarse-precisions` not as long as
`precisions` or one past its level's precision, or a `cost` it does not
know. It treats a
`cost-per-km` that is not a uint as not given.

**Levels.** The network is split into levels, each edge into exactly one: level
0 holds the roads a long route keeps to, motorways and trunk roads, and each
level after it the roads below the one before. A level is cut into cells of
its precision; the geohash is the one `geohash-cover` defines. A vertex
belongs to each level that has one of its edges, and has a cell at each.

**Coarse cells.** Where a level has few vertices, a cell of its coarse
precision may hold them instead: every vertex of the level in that coarse
cell, and then no cell of the level's precision inside it is a document. A
countryside of a few paths is then a few documents rather than many, and
opening the file reads fewer offsets. Which coarse cells a writer makes is
its own choice; a coarse cell's `r` holds the cells all along its sides,
which a reader reading ahead reads in one round. The cell of the level's precision that holds a point is the
document of that cell, or else of the coarse cell holding it, or none.

**Terms.** A cell's term is its level, as one decimal digit, then its geohash:
`0xn7`, `1xn76u`, `2xn76ur`; a coarse cell's is its level and its own
geohash, shorter. The documents are the cells, in the order of
their terms, so that each level is a run starting at its `level-starts`. The
tokenizer leaves a term as it is (`identity`, `space-split`). Each payload
block holds one document, so that reading a cell reads that cell and nothing
else.

**Vertex keys.** A vertex at a level has the key `doc × 2^local-bits + i`, where
`doc` is its cell there and `i` its place in that cell's `n`. Every key is
below 2^53. An edge names the vertex it goes to by its key, so following it
reads the cell `⌊key / 2^local-bits⌋` by document ID (`SPEC.md` §4, payload by
document ID), without the dictionary.

**Payload.** A cell's payload is a JSON object (RFC 8259) in UTF-8, and holds:

- `n`: its vertices, `vertex-width` numbers each, the first two the vertex's
  longitude and latitude in integer millionths of a degree. The point is in
  the cell, to within that rounding.
- `e`: the edges leaving its vertices at its level, `edge-width` numbers each:
  the place in `n` of the vertex it leaves, the key of the vertex it goes to
  at the same level, and its cost, a non-negative integer in the `cost` unit.
  A road driven both ways is two edges.
- `u`: the same vertices at the other levels, two numbers each: a place in
  `n` and the vertex's key at another level. Moving between a vertex's levels
  costs nothing.
- `r`: the documents of the cells around it at its level, for a reader to
  read ahead: those holding the cells of the level's precision next to it
  all round, eight for a cell of that precision and more along a coarse
  cell's sides.

Each is a flat array of integers; `e`, `u` and `r` may be empty. The numbers past
the first ones in a vertex or an edge, and the object's other keys, are the
application's, and a reader that does not know them ignores them. Such a
field may restrict the network, as turns a car may not make do; a reader that
ignores it answers for the network without that restriction. A payload
otherwise not in this form makes the question unanswerable, and a reader
reports an error.

**The question.** The cheapest route from one vertex to another: a path along
edges, and between a vertex's levels, whose costs add up to the least. A
search finds its ends by looking up the cells around them, which is a query
of those terms, and reads every cell after that by document ID, each read
bounded as `SPEC.md` §4 says; how many it makes depends on how far the search
spreads, and no profile bounds that.

With `cost-per-km`, every edge costs at least its ends' distance in kilometres
times `cost-per-km`, the distance being along a sphere of radius 6,371 km
between the points as `n` writes them; a writer that gives it makes sure of
that, so that an A* search may use it and still find the cheapest route.

**Conformance.** Tested with the routing engine (`js/test/routing.test.js`), the one reader so far.

### `graph-ch`

Contraction hierarchies over the first levels of a `graph-cells` network, in
a file of its own, so that a long route is searched over a few thousand
vertices and a short one reads nothing of it (Re:Earth Whereabouts'
`pipeline/drive-route/ch.ts`). Read by the routing engine, `mokuji/routing`
in TypeScript.

**The network.** The file is bound to one `graph-cells` file (`SPEC.md`
§6.1): a source with its digest. The hierarchy is over that network's levels
0 to `levels` − 1, its *upper levels*: their edges, and the vertices that
have one. A vertex there is named by its key at the first upper level it is
at. The hierarchy is built over the edges' costs as the network has them,
or, with `costs` `weighed`, over the application's weights of them: each
edge's weight an integer no less than its cost, or the edge left out, so
that `cost-per-km` stays a bound.

**Parameters.**

| Key | Type | Required | Meaning |
|---|---|---|---|
| `levels` | uint | yes | How many of the network's levels, from 0, the hierarchy is over; at least 1, at most the network's |
| `precision` | uint | yes | The geohash length of the hierarchy's cells, 1 to 12 |
| `unpack-start` | uint | yes | The first unpack document |
| `vertex-width` | uint | yes | Numbers a vertex takes in `p`, at least 3 |
| `edge-width` | uint | yes | Numbers an edge takes in `e`, at least 6 |
| `original-width` | uint | yes | Numbers an original edge takes in `o`, at least 7 |
| `costs` | text | no | What the hierarchy's costs are: `network`, the network's own, unless given; or `weighed`. In the profile from its first release, so a reader knows it and refuses another value |

A reader ignores a parameter it does not know, and does not search a file
whose parameters it cannot use, or that is not bound to the network it is
given.

**The hierarchy.** The vertices are put in an order, their *rank*, and every
vertex but those of the *core* is contracted in turn, lowest rank first: an
edge is kept, and each path through a contracted vertex that might be the
cheapest between its ends is replaced by a *shortcut*, an edge of the two it
joins, costing their sum. The core's vertices are never contracted and rank
above all others. Every edge, original or shortcut, has an `id`, unique in
the file, and a shortcut's is greater than its two edges'. Between any two vertices of the upper levels, the hierarchy then
holds a cheapest path of the network's upper levels that climbs by edges
each to a higher rank, crosses the core by edges between core vertices, and
descends by edges each to a lower rank. An edge is of one of three kinds,
and kept with the end of lower rank, its *owner*: 0, *up*, from its owner to
a vertex of higher rank; 1, *down*, from a vertex of higher rank to its
owner; 2, between two core vertices, from its owner.

**Terms and documents.** A vertex outside the core is in the cell of its
point at `precision`, whose term is `c` then the geohash (`cxn76u`); the
core's vertices are all in one document, whose term is `top`. The documents
of those terms come first, in term order, so the core's is the last of them;
the unpack documents follow from `unpack-start` and have no terms. Each
payload block holds one document.

**Payload.** A cell's payload, and the core's, is a JSON object in UTF-8:

- `k`: its vertices' names.
- `p`: its vertices, `vertex-width` numbers each: longitude and latitude as
  the network writes them, then the vertex's unpack document less `w`.
- `w`: where the unpack documents of its vertices begin; for a document
  whose vertices own no edge, where they would.
- `e`: the edges its vertices own, `edge-width` numbers each: the owner's
  place in `k`, the kind, the other end's name, the cost, the `id`, and the
  document the other end is in.
- `u`: its vertices' keys at the network's other levels, two numbers each: a
  place in `k` and a key, as the network's `u` has them.

An unpack document is a JSON object holding what its owners' edges stand
for, so that a path found in the hierarchy is told as the network's edges:

- `s`: the shortcuts, four numbers each: the `id`, the `id`s of the two
  edges it joins in order, and the unpack document of their owner, which is
  the vertex the shortcut passes.
- `o`: the original edges, `original-width` numbers each: the `id`, the
  network level it is at, its start's key and its end's at that level, its
  end's longitude and latitude as the network writes them, and its cost as
  the network has it, whatever the hierarchy weighed it.

As in `graph-cells`, each is a flat array of integers and may be empty,
numbers past the profile's and other keys are the application's, and a
payload otherwise not in this form makes the question unanswerable.

**The question.** The cheapest route, as in `graph-cells`, with the network's
upper levels searched through the hierarchy, everywhere, and the levels
below them only within a distance of either end. A path leaves the upper
levels only where it may take a lower level's edge, so within that distance
of an end; and it comes down to such a vertex, or to an end, by edges each
to a lower rank. A reader reads the core whole, since every long search
reaches it; finds the hierarchy's vertices within the distance of either end
by their cells, with the ends' own; collects the edges down into them, and
into the vertices those come from, by climbing from them by document ID;
then searches forward, up, across the core, down those edges, and off the
upper levels near an end; and reads the unpack documents of the edges it
took, a round for each depth of shortcuts.

Over weights, the question is the route cheapest by them: the levels below
the upper ones are weighed as the hierarchy weighed its edges, which only
the application can do (in the routing engine, by its rules). A reader that
cannot does not search such a file with levels below it; over every level,
it searches it as any other. A route's cost is then its weight, and the
edges it took say their costs.

## Candidates

Written down from what a demo already does, and not registered until what is
listed as open is settled and it meets
[What is registered](#what-is-registered).

### `ivf-pq`

Approximate nearest neighbours: vectors grouped by cluster, a cluster's
vectors consecutive documents, product-quantized codes as payload, the
centroids and codebooks in an application section (`demo/vector`). A query
reads the clusters nearest it by document ID, without the dictionary. The demo
records `index=ivf-pq`, `clusters`, `code-bytes` and `align` in `attrs`.

Open: where the cluster boundaries are (the demo keeps their sizes beside the
centroids), the layout of the application section, and the distance.

### `cell-terms`

Things near a point, found by completing a prefix: each document is a place
or a point of interest, and its terms are the geohash cell it is in, at one
or more precisions, alone or before its names (`<cell>:<name>`). A cell's
documents are numbered by a coarser cell, then by rank, highest first, so a
cell's postings, and the completions of `<cell>:<what was typed>`, come best
first. A reader completes the cells around a point (3 × 3, or the 2 × 2 on
the point's side of its cell), merges by rank and distance, and has the
nearest best-ranked things for a few range reads, with no spatial index.
Written down from Re:Earth Whereabouts' near files:
`near.mokuji`, the populated places nearest a point, whose only term is a
place's cell of 5 characters, numbered by its cell of 4; and
`JP.near.mokuji`, a country's points of interest near a point as a name is
typed, whose terms are a name keyed by the cell at 5 and 6 characters
(`xn76f:セブン-イレブン 渋谷店`). The files record `near_precisions`,
`near_separator` and `near_numbered_by` in `attrs`, and the manifest lists
where a file has documents as cells of 3 characters (`cover`), so that a
reader skips a file a point is far from without opening it. `demo/reverse`
makes cells terms in the same way.

Open: the parameters, as names and CBOR types (the precisions, the
separator, the precision the documents are numbered by); whether the cells
a file covers belong in its metadata, where a reader reads them on opening,
or beside the file as Whereabouts keeps them; how a term's name is
normalized after the cell, which the tokenizer does today; and the reader's
query, the cells looked up and how rank and distance are merged, which the
profile would fix and every library would then read alike.

### `grid-tiles`

A regular grid of values, such as a geoid model, cut into square tiles. Each
tile is a document and a payload block, so a value at a point costs one tile
rather than the whole grid (`demo/geoid`, on GSI's grids as
[japan-geoid-go](https://github.com/eukarya-inc/japan-geoid-go) embeds them,
and on EGM2008 at 2.5′).
The tile and its document ID are arithmetic from the point, and the payload is
read by that ID. The dictionary holds a term for each tile with data, which
finds nothing a reader could not compute. Tiles overlap their neighbours by a
row and a column, so a bilinear interpolation reads one tile wherever the point
falls. For ジオイド2024 with the sea included, that is one range read of about 4
to 6 KB, against 3.78 MB for the whole grid; for EGM2008, about 7 KB against
34.9 MB as published. The demo's files follow a private profile,
`x-grid-tiles`, whose parameters are `x-min`, `y-min`, `x-denom`, `y-denom`,
`x-num`, `y-num`, `tile`, `overlap`, `nodata` and `encoding`; how a stored
integer becomes metres, as `scale` (a power of ten, as its exponent) or as
`scale-factor` and `add-offset`; and `wrap-x=1` for a grid whose columns go
round the Earth, where the last column of tiles overlaps the first column of
the grid.

A tile is predicted planar inside itself (left + up − upper-left), written as
zigzag varints, and stored as opaque payload (codec 0). Against the grid
compressed whole, that costs 5–12% at 32 points a side, up to 4% at 64, and
under 1% from 128, where a land-only grid's tiles of open sea hold nothing
(`tools/grid-tiles.py`). The overlap adds 3%. Payload codec 1 would cost 33–66%
before padding: it predicts a row only from the row above, holds one row
length for the whole file, and at most 255 values a document.

Open: where the encoding inside a tile is written down. Opaque payload leaves
it to the profile; a third payload codec would put it in the specification.
Also open: the parameters, as names and CBOR types; whether a value is
written down one way, where the demo keeps each publisher's arithmetic; and how
a reader interpolates, since a cubic needs a wider overlap.
