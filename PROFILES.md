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
| `edge-link` | uint | no | The place in an edge's numbers of its link, 3 or more and below `edge-width`; without it, the file has no transitions (below) |
| `turn-back` | array of two uint | no | A place in a vertex's numbers, 2 or more and below `vertex-width`, and a mask, 1 to 2^31 − 1: a route turns back only at a vertex whose number there, an integer from 0 to 2^31 − 1, has a bit of the mask (below); without it, anywhere |

A reader ignores a parameter it does not know, and does not search a file
whose parameters it cannot use: one missing or out of range, `level-starts`
not as long as `precisions`, `coarse-precisions` not as long as
`precisions` or one past its level's precision, or a `cost` it does not
know. It treats a
`cost-per-km` that is not a uint as not given. A reader that does not know
`edge-link` or `turn-back` answers for the network without what they
restrict, as for any field of the application's it ignores.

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

**Links and transitions.** With `edge-link`, each edge names a *link*: the
integer at that place among its numbers, which the writer gives to the
stretch of the network the edge is part of, such as a road between two
junctions taken one way, a line of a railway, or a corridor of a building.
0 names none. A *transition* is a move at a vertex from an edge of one link
onto an edge of another, or of the same. A route starts at its first vertex
arriving by link 0. Moving between a vertex's levels is not a transition: a
route that changes level at a vertex is still arriving by the link it came
by. A cell may say what some transitions at its vertices cost, in two more
keys of its payload, each a flat array of integers; a vertex at several
levels has the same entries in each of its cells, since a route leaving it
at a level reads that level's cell:

- `t`: transitions, four numbers each: the vertex's place in `n`, the link
  arrived by, the link left by, and what the move adds to the route's cost:
  −1 for a move not to be made, as a turn a car may not take, or a cost in
  the file's `cost` unit, as the time to change trains. A move no entry
  names adds nothing; no two entries name the same move at a vertex.
- `q`: the steps of *sequences*, transitions that count only when made one
  after another, as a turn barred only straight after another turn: six
  numbers each, the vertex's place in `n`, the sequence (an integer naming
  it in the file), the step's number from 0, the link arrived by, the link
  left by, and −2 when the sequence goes on after the step, or else what the
  whole sequence adds, as in `t`. A sequence's steps are numbered 0 on, one
  of each number; every step but its last says −2, and its last does not.

A route making step 0 of a sequence is then *along* step 1 of it. A route
along step k of a sequence that makes step k is along step k + 1, or, if
step k is the last, has made the sequence, and adds what that step says.
At a vertex where the sequence has no step k, a route along it stays along
it while it leaves by the link it arrived by, other than 0; any other move
ends it. A route may be along several sequences at once, and along a step
of one once, however it got there. A route's cost is
its edges' costs and what its transitions and sequences add; a move that one
of them says −1 for is not made. A reader that keeps to transitions keeps,
for each vertex a route reaches, the link it arrived by and the sequences it
is along, so that it is searched once in each.

With `turn-back`, a route does not step from a vertex back to the vertex it
arrived at it from (by any of that vertex's keys), as a car does not turn
round in the road, but at a vertex whose number at `turn-back`'s place has a
bit of its mask, as at a dead end, where it may. After a move between
levels, the vertex arrived from is still the start of the last edge taken.

**The question.** The cheapest route from one vertex to another: a path along
edges, and between a vertex's levels, whose costs, and with `edge-link` its
transitions' (above), add up to the least, and that with `turn-back` turns
back only where the file says it may. A
search finds its ends by looking up the cells around them, which is a query
of those terms, and reads every cell after that by document ID, each read
bounded as `SPEC.md` §4 says; how many it makes depends on how far the search
spreads, and no profile bounds that.

With `cost-per-km`, every edge costs at least its ends' distance in kilometres
times `cost-per-km`, the distance being along a sphere of radius 6,371 km
between the points as `n` writes them; a writer that gives it makes sure of
that, so that an A* search may use it and still find the cheapest route.

**Conformance.** Tested with the routing engine (`js/test/routing.test.js`,
and for transitions and `turn-back` `js/test/transitions.test.js`, against a
search written from this entry alone), the one reader so far.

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
| `ends` | uint | no | 1 if each edge has, after its six numbers, the four that say how it starts and ends (below); 0 unless given. Required 1 over a network with `edge-link` or `turn-back` |
| `turn-back` | array of two uint | no | As the network's, over `p`: a place in a vertex's numbers, 3 or more and below `vertex-width`, and a mask. Required over a network with `turn-back` |
| `places` | uint | no | 1 if an original edge's last number in `o` is its place among the edges of its start's cell (below); 0 unless given |

A reader ignores a parameter it does not know, and does not search a file
whose parameters it cannot use, or that is not bound to the network it is
given. A reader that keeps to the network's transitions or `turn-back` does
not search, keeping to them, a hierarchy without what they need here.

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

The numbers of an original edge after its seven are its numbers in the
network after the first three, the application's (and with `edge-link` its
link), as the network has them. With `places`, its last number is its place
among the edges of its start's cell at its level (where its numbers start in
that cell's `e`, divided by the network's `edge-width`), so that a route
found through the hierarchy names the network's edges as one found over the
network does, and what is kept by them, as a `graph-lines` file's lines, can
be read without the network's cells. Last, so that a reader that does not
know `places` reads the network's numbers where they were.

As in `graph-cells`, each is a flat array of integers and may be empty,
numbers past the profile's and other keys are the application's, and a
payload otherwise not in this form makes the question unanswerable.

**Transitions.** Over a network with `edge-link` or `turn-back`, these
vertices are never contracted: one that a transition or a step of a
sequence is at, the ends of an edge of a link (other than 0) a route is
along between two steps of a sequence, and, with `turn-back`, one with an
edge to itself, at which a route may turn round. They are in the core, and
the core's document has their `t` and `q`, as the network's cells have
them, by their place in `k`. A shortcut then stands for a path whose
vertices between its ends no transition is about, and that turns back at
none of them where the network says it may not. With `ends`, an edge's
numbers after its six are the link it leaves its start by, the link it
arrives at its end by, and the names (as above, a vertex's key at the first
upper level it is at) of the vertex after its start and of the vertex before
its end; an original edge's are its own link twice, and the names of its
end and of its start. A route through the hierarchy keeps to transitions
and to `turn-back` at the ends of the edges it takes as at the network's
vertices, so a search through it keeps to them always: the shortcuts leave
out the moves they bar. A writer proves a shortcut needless by another path
(a witness) that costs no more, passes no vertex a transition is about,
turns back nowhere it may not, and, at an end that a transition is about,
leaves or arrives by the same link as the shortcut, and at an end where a
route may not turn back, by the same vertex.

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

Written down from what a demo already does, or an engine is about to, and
not registered until what is listed as open is settled and it meets
[What is registered](#what-is-registered).

### `graph-lines`

The line of each edge of a `graph-cells` network between its two ends, and
what the edge is called, in a file of its own, so that a route is drawn
along its roads or paths and named, and a search that wants neither reads
none of it. Written down from Re:Earth Whereabouts' `walk-lines.mokuji` and
`drive-lines.mokuji`; read by the routing engine, `mokuji/routing` in
TypeScript.

**The network.** The file is bound to one `graph-cells` file (`SPEC.md`
§6.1). Its document d holds the lines of the edges of the network's
document d, so that it is read by document ID, in the same round as any
other cell's; its terms are none a reader needs.

**Parameters.**

| Key | Type | Required | Meaning |
|---|---|---|---|
| `head` | uint | no | Numbers of an item before its points, at least 1; 1 unless given |

**Payload.** A document's payload is a JSON object in UTF-8, and holds:

- `l`: an item for each edge in the cell's `e`, in its order. An item is an
  array: `head` numbers, the first a place in `a` or −1 for none, and the
  rest the application's; then the points strictly between the edge's ends,
  from its start, two numbers each, the longitude and latitude in integer
  millionths of a degree less those of the point before it, the first less
  its start's as `n` writes it. Or an item is an integer, for an edge whose
  line is that of an edge the other way between the same two vertices,
  reversed, with its attributes: n, 1 or more, for the edge at place n − 1
  among the edges of the cell of its end (its `to` key's document); or 0,
  for the first edge in that cell's `e` from its end back to its start whose
  item is an array, which a reader finds in that cell of the network. The
  item named is an array, not another integer; its `head` is the edge's as
  written, not reversed, and the application's numbers there are to read
  the same either way.
- `a`: the attributes items name, each an array of strings, numbers and
  nulls, whose meaning is the application's, such as a road's name and its
  route numbers.

Other keys are the application's, such as names of junctions.

**The question.** The line of a route found over the network, or through a
`graph-ch` hierarchy with `places`, and its edges' attributes: the
documents of the cells its edges start in, and of the cells they end in
where an item names one there, read in one round.

Open: whether an item of 0, which a reader can resolve only with the
network's cell of the edge's end, is worth the bytes it saves against
naming the place (over Tokyo's 23 wards, Whereabouts' walk lines grow by
0.2 MB with 0 and by 1.9 MB naming every place, and a route through a
hierarchy then reads cells of the network it otherwise would not);
whether the attributes belong in each document or in one table of the file;
and a coarse cell's document, which holds many cells' edges and may be
large.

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

A regular grid of values, such as a geoid model or the height of the ground,
cut into square tiles. Each tile is a document and a payload block, so a value
at a point costs one tile rather than the whole grid (`demo/grid`, on EGM2008
at 2.5′, and on Mapterhorn's terrain round Mt. Fuji resampled to an
arcsecond). The tile and its document ID are arithmetic from the point, and
the payload is read by that ID. The dictionary holds a term for each tile with
data, which finds nothing a reader could not compute. Tiles overlap their
neighbours by a row and a column, so a bilinear interpolation reads one tile
wherever the point falls. For EGM2008 that is one range read of about 7 KB,
against 34.9 MB as published; for the terrain, in tiles of 32, about 1.6 KB
against 1.09 MB of source tiles. The demo's files follow a private profile,
`x-grid-tiles`, whose parameters are `x-min`, `y-min`, `x-denom`, `y-denom`,
`x-num`, `y-num`, `tile`, `overlap`, `nodata` and `encoding`; how a stored
integer becomes metres, as `scale` (a power of ten, as its exponent) or as
`scale-factor` and `add-offset`; and `wrap-x=1` for a grid whose columns go
round the Earth, where the last column of tiles overlaps the first column of
the grid. Read and written by an engine in TypeScript, `mokuji/grid`.

What a reader needs, in the demo's files:

- **The parameters.** Each is decimal text, as the demo writes them, since
  the library writers put no negative integer in metadata; or a CBOR number, which
  `mokuji/grid` reads too. `encoding` is `planar-zigzag-varint` and
  `overlap` is 1; a reader refuses any other.
- **The grid.** Point (column i, row j) is at x-min + i / x-denom, y-min +
  j / y-denom: rows run from the south, columns from the west. There are
  x-num by y-num of them. With `wrap-x=1`, x-num / x-denom is 360°, to a
  part in 10^9, and a column is taken modulo x-num.
- **The value.** A stored integer v, `nodata` among them, is an int32. It is
  v × 10^`scale` metres, so that `scale` −2 is centimetres; or else
  `add-offset` + `scale-factor` × v metres. A negative scale divides v by
  10^−scale and a positive one multiplies it by 10^scale, each power exact,
  since 29 / 100 is the float nearest 0.29 and 29 × 0.01 is not.
- **The tiles and their documents.** With T the `tile` parameter, tile (row r,
  column c) is document r · ⌈x-num / T⌉ + c, and there is a document for every
  tile, ⌈x-num / T⌉ by ⌈y-num / T⌉ of them. It holds the points from column
  c·T to c·T + T and row r·T to r·T + T, both ends included: T + 1 a side,
  clipped at the grid's north and east edges. Where the grid wraps, the
  column past the last is column 0, so the last column of tiles holds it.
- **A tile's payload.** Its points, row by row from the south-west, each the
  difference between the stored integer and left + up − upper-left, where a
  neighbour off the tile counts as `nodata`; each difference zigzag-encoded
  and written as an unsigned LEB128 varint. `nodata` is also the integer for
  a point with no value. An empty payload is a tile with no value at all.
- **The terms.** A tile with a value has the term `r<row>c<col>`, both numbers
  zero-padded to the digits of the larger of ⌈x-num / T⌉ − 1 and ⌈y-num / T⌉
  − 1, so that the terms sort as the tiles do; a tile without one has no term.
- **Reading a point.** gx = (x − x-min) × x-denom, taken modulo x-num where
  the grid wraps, and gy = (y − y-min) × y-denom; i = ⌊gx⌋, j = ⌊gy⌋,
  fx = gx − i, fy = gy − j. With v00 the value at (i, j), v01 at (i + 1, j),
  v10 at (i, j + 1) and v11 at (i + 1, j + 1), in metres, the value is,
  evaluated in float64 in this order, as japan-geoid-go's `GetHeight` does:
  v00 where fx = fy = 0; v00 × (1 − fy) + v10 × fy where fx = 0;
  v00 × (1 − fx) + v01 × fx where fy = 0; and otherwise
  v00 × (1 − fx) × (1 − fy) + v01 × fx × (1 − fy) + v10 × (1 − fx) × fy +
  v11 × fx × fy. There is no value where a point the branch uses is
  `nodata`, nor past the last column or row of a grid that does not wrap. A
  gx past x-num − 1 of a grid that does not wrap, by no more than
  4·ε·((|x| + |x-min|)·x-denom + x-num − 1), with ε 2^−52, is taken as
  x-num − 1, and gy likewise against y-num − 1, so that a point given as
  exactly the east or north edge has the value of the points on it.

A tile is predicted planar inside itself (left + up − upper-left), written as
zigzag varints, and stored as opaque payload (codec 0). Against the grid
compressed whole, that costs rough terrain 5% at 32 points a side, 1% at 64
and nothing at 128, and a smooth geoid 33%, 16% and 8%, as a tile's first row
and column are predicted from nothing (`tools/grid-tiles.py`, on `demo/grid`'s
terrain round Fuji and EGM2008). The overlap adds 3% at 64 and 1.5% at 128 on
both. Payload codec 1 would cost 12–77% at 64 before padding: it predicts a
row only from the row above, holds one row length for the whole file, and at
most 255 values a document.

Open: where the encoding inside a tile is written down. Opaque payload leaves
it to the profile; a third payload codec would put it in the specification.
Also open: the parameters, as names and CBOR types; whether a value is
written down one way, where the demo keeps each publisher's arithmetic; and how
a reader interpolates, since a cubic needs a wider overlap: `mokuji/grid`
interpolates bilinearly, as the demo does, and reads only files whose tiles
overlap by 1.

### `morph-dict`

The dictionary of a morphological analyzer of the MeCab kind, IPADIC most
often, so that a reader with no dictionary of its own can split Japanese
text into words by reading only the entries that text could hold. A
morphological tokenizer needs its dictionary at query time as well as at
index time, which is what keeps one from a reader with no server
(`TOKENIZERS.md`, "Why bigrams rather than morphology"); here the reader
range-reads the dictionary instead of loading it. To be read by a
morphology engine in TypeScript, `mokuji/morph`.

A dictionary is two files: this one, its words, and a `morph-matrix` file,
its connection costs (below). They are two because they want different
payload blocks, and a file has one block size: a word is a few dozen bytes,
and reads best with its neighbours in a block that compresses; a row of the
matrix is kilobytes, and a split needs a few of its costs, from a few dozen
rows out of a thousand or more. Measured with IPADIC on seven texts, with
the matrix a row a document and the row of every word found read, one file
read 1.3 to 14 times the bytes the two read together after opening, with a
document a block or 64; the second
file costs one more read to open (`demo/morph`). This
file names the matrix's documents by context ID, so it is bound to the
matrix file (`SPEC.md` §6.1), and a reader does not split with the two
unless the pair holds.

**Parameters.**

| Key | Type | Required | Meaning |
|---|---|---|---|
| `surfaces` | uint | yes | How many surface documents there are, at least 1; the header follows them |
| `max-length` | uint | yes | The most code points in a term, at least 1 |
| `max-group` | uint | yes | The most code points in a grouped unknown word past its first, at least 1 (MeCab: 24) |

A reader ignores a parameter it does not know, and does not read a file
whose parameters it cannot use: one missing or out of range, or a document
count other than `surfaces + 1`.

**Terms and documents.** A term is a surface form, as the dictionary writes
it, and the tokenizer leaves it as it is (`identity`). The file has no other
terms. Surface *i* in term order is document *i*, holding every entry with
that surface; its postings are that one document, which a writer may write
as implied (`SPEC.md` §5.3.4). After the `surfaces` surface documents comes
one header document, the last. How many documents a payload block holds is
the writer's.

**Payload.** Every payload is a JSON array or object in UTF-8, under the
opaque payload codec.

- A surface document: an array of its entries, each an array that starts
  with the left context ID, the right context ID, the word cost, and the
  index of its part of speech in the header's `pos`.
- The header: an object holding
  - `pos`: the parts of speech, each as text: the leading features of an
    entry that the writer takes as its part of speech, joined by commas
    (IPADIC's first four, `名詞,固有名詞,地域,一般`).
  - `categories`: the character categories, each an array of its name, then
    whether it always makes unknown words, whether it groups, and its length,
    as a boolean, a boolean and a uint; the names are distinct. There is at
    least one and at most 1024, so that a reader can hold a character's
    categories as a set of bits; `char.def` tables have about a dozen.
    Category 0 is the default, `DEFAULT` in `char.def`.
  - `ranges`: arrays of a first code point, a last, both at most U+FFFE, and
    the indexes in `categories` of the categories a character in that range
    is in, each once, the first of them its own. Where ranges overlap, the
    later wins. A character in no range is in category 0 alone, and one past
    U+FFFE is in U+0000's categories, as in MeCab, whose table stops at
    U+FFFE and which reads a character past U+FFFF as U+0000.
  - `unknown`: for each category, by its index, an array of at least one
    unknown-word entry, each as a surface document's entries are.

Context ID 0, on both sides, is the start and the end of the text, which
cost nothing as words. Costs are integers from −2^31 to 2^31 − 1. Values past
the first four in an entry — a reading, a base form — and the header's other
keys are the application's, and a reader that does not know them ignores
them. A payload otherwise not in this form, or one naming a context ID the
matrix does not have, a part of speech or a category that does not exist,
makes the question unanswerable, and a reader reports an error.

**Unknown words.** Two characters are *alike* when they share a category,
any of the ones `ranges` gives them. A *chain* after a character is the run
of characters that follow it, each alike with the one before it.

Nodes start at the start of the text and wherever a node ends. At each such
position, the reader first passes over the character there, if it is alike
with U+0020, and the chain after it; no node holds what it passes over, and
if that is the rest of the text, no node starts there. Then, from the
character *x* it has reached, with *c* its own category, it makes, in this
order, a node for each entry, in its order, of:

- each dictionary word that starts at *x*, shortest first;
- and, if *c* always makes unknown words or there was no such word, *c*'s
  unknown-word entries:
  - if *c* groups, for *x* and its chain, unless the chain is longer than
    `max-group` code points;
  - for each length *n* from 1 to *c*'s length in turn, for *x* and the
    *n* − 1 characters after it, stopping before the first of those that is
    not alike with *x*, and, if *c* groups, before the length of *x* and its
    chain, whether its node was made or not.

If after that no node starts there, it makes one of *x* alone for each of
*c*'s entries. A length of 0 makes no node by length. A node starts where
the reader began passing over, so that what it passed over is between the
node and the one before it.

**The question.** The lowest-cost split of a text into words: the path from
start to end, through a lattice of dictionary and unknown-word nodes, whose
word costs and connection costs add up to the least, a connection costing
the matrix's cost of the earlier node's right context ID followed by the
later node's left context ID. The end is the last position, up to the text's end, where
a node ends, so that what the reader passes over at the end of a text is in
no word.

Equal costs are settled as MeCab settles them. The nodes are *connected* a
position at a time from the start, each position's in the reverse of the
order they were made; connecting a node chooses, among the nodes that end
where it starts, the one through which the path to it costs least, and of
those, the one connected last. The end is connected last of all.

This gives MeCab's split wherever MeCab gives one. MeCab has limits this
does not: its costs are 16-bit, it allows 17 categories and lengths to 15,
it gives up on a text whose path costs 2^31 − 1 or more, and it looks no
further than 65,535 bytes ahead, so that a run of spaces longer than that
ends in an unknown word.

A reader reads the header once, when it opens the file;
looks up exactly each substring of up to `max-length` code points the text
holds, not as a query, since almost none of them is a term; reads the
surface documents it found; builds the lattice; then reads from the matrix
file, by document ID, the tiles holding the costs of the connections the
lattice has: each node ending where another starts, to that node, and each
ending at the end, to the end. Its reads grow with the text's length times
`max-length`, each bounded as `SPEC.md` §4 says.

The two files redistribute the dictionary, so its license and credit go in
each one's `license` and `attribution` (`SPEC.md` §6).

The rules above are written from MeCab 0.996's source, and the engine gives
MeCab's split, word for word and part of speech for part of speech, on
10,000 sentences of the PLATEAU specifications and of 青空文庫 with IPADIC
(`demo/morph`).

Open: whether the text is normalized before it is looked up; and how an
index split by this dictionary says so
— a tokenizer identifier, private or registered, whose parameter names the
dictionary by the digest of its source rather than of this file, which a
rebuild changes. `TOKENIZERS.md` ("Why there is no ICU or morphological
entry") rules out naming an analyzer; a dictionary named by its digest and a
split this entry defines may answer that, and an engine that splits a query
and passes the terms to `rank` needs nothing more from the core libraries.

### `morph-matrix`

The connection costs of a `morph-dict` dictionary, each row cut into tiles
of `columns` costs, a tile a document, in a file of their own, which the
dictionary's file is bound to.

**Parameters.**

| Key | Type | Required | Meaning |
|---|---|---|---|
| `left-size` | uint | yes | How many left context IDs there are, at least 1 |
| `right-size` | uint | yes | How many right context IDs there are, at least 1 |
| `columns` | uint | no | How many costs a tile holds, from 1 to `left-size`; `left-size`, a row a tile, if absent |

A reader ignores a parameter it does not know, and does not read a file
whose parameters it cannot use: one missing or out of range, or a document
count other than `right-size` × ⌈`left-size` / `columns`⌉.

**Terms and documents.** With *t* = ⌈`left-size` / `columns`⌉ tiles a row,
tile *k* of row *r* is document *r* × *t* + *k*, and holds the costs of
left context IDs *k* × `columns` on, `columns` of them, the last tile of a
row the rest. Its term is its document ID in decimal, padded with zeros to
the width of the last's (`0042`), so that the terms ascend as the tiles do
and their postings may be implied. The tokenizer leaves a term as it is
(`identity`). A reader reads a tile by document ID and never needs its
term; the terms are there because a file has at least one. How many
documents a payload block holds is the writer's; one, so that reading a
tile reads that tile, is what the measurements used.

A split needs few of a row's costs, and from a few dozen rows, so tiles
narrower than a row read less, and most so where the left context IDs a
split mostly needs share a row's first tiles. A writer may number the left
context IDs to that end, in both files, as long as 0 stays 0: renumbered,
the dictionary splits as before, its words' left context IDs aside. With
IPADIC's numbered by how many connections to each the lattices of 2,000
sentences of the PLATEAU specifications and of 青空文庫 had, and tiles of
256, a tile a block, the matrix's
reads after opening fell from 160 KB to 47 KB a sentence of the PLATEAU
specifications, and from 171 KB to 55 KB of 青空文庫, other sentences than
those, against a row a tile in IPADIC's numbering (`demo/morph`). The file
grew from 2.9 MB to 3.5 MB. Tiles of 128 read about as much as 256: past
8,192 payload blocks, a file's payload offsets are in chunks (`SPEC.md`
§5.5.1a), read on the way.

**Payload.** A tile is a JSON array in UTF-8, under the opaque payload
codec, of its costs, integers from −2^31 to 2^31 − 1: the cost of a node
whose right context ID is the tile's row followed by one whose left context
ID is the index, counted from the tile's first. MeCab's `matrix.def` gives
the right size first, and the right context ID first on each line. A tile
otherwise not in this form makes the question unanswerable, and a reader
reports an error.

### `static-embedding`

A static embedding model, a vector for each piece of a SentencePiece
Unigram vocabulary, so that a reader with no model of its own can turn a
text into a vector, as a query to `ivf-pq` or to rank by, by reading only
the pieces that text could hold. The vector of a text is the mean of its
pieces' vectors, as sentence-transformers' `StaticEmbedding` computes it
(model2vec's models are the same kind). Read by an engine in TypeScript,
`mokuji/embed`, whose files follow it under a private identifier,
`x-static-embedding`, until it is registered.

**Parameters.**

| Key | Type | Required | Meaning |
|---|---|---|---|
| `pieces` | uint | yes | How many piece documents there are, at least 1 |
| `others` | uint | yes | How many documents follow them before the scores: the unknown piece's and the added tokens', at least 1 |
| `dims` | uint | yes | How many dimensions a vector has, at least 1 |
| `max-length` | uint | yes | The most code points in a piece, at least 1 and at most 64 |
| `quantization` | text | yes | How a vector is stored: `f32` or `int8` |

A reader ignores a parameter it does not know, and does not read a file
whose parameters it cannot use: one missing or out of range, a
quantization it does not know, or a document count other than `pieces` +
`others` + 2.

**Terms and documents.** Each entry of the vocabulary is a piece, one term,
its text in UTF-8 (`▁` included), and one document, the pieces' documents
first, in term order: the term numbered *i* names document *i*, its one
posting implied, and a reader refuses a term that does not. The unknown
piece and the added tokens that are in the vocabulary (`<unk>`, `<s>`) are
pieces too, as they are to `tokenizers`, which chooses them where the
normalizers make their text, as from `＜ｓ＞`. Then the other documents: the
unknown piece's and each added token's, in the order the header lists
them, so that a reader finds them without looking them up. Then the
scores, one document; then the header, last. The tokenizer leaves a term
as it is (`identity`): a reader looks up every substring a piece could be,
exactly, not a query.

**Payload.** Binary, under the opaque payload codec, read as the bytes
stored; a file whose payload is integers is refused. All little-endian. A
piece's document, and each of the others, holds a vector: its ID in the
model's vocabulary, a uint32, then `dims` float32s for `f32`, or for
`int8` a float32 scale and `dims` int8s, each times the scale. The
scores' document holds a float64 for each piece, in document order: the scores are apart from the vectors so that a split weighs every
piece a text could hold and reads the vectors of only those it chooses.
Float64, because the scores of a model's `tokenizer.json` are, and in
float32 a quarter of them would round and could change a split. The header
is a JSON object in UTF-8:

- `normalizers`: what the text goes through first, in order, of `nmt`,
  `nfkc` and `lowercase`, as Hugging Face's `tokenizers` names them.
- `metaspace`: `replacement`, the character a space becomes (`▁`), and
  `prepend`, `always`, `first` or `never`.
- `unknown`: `document`, the document of the unknown piece; `score`, the
  score of an unknown character, the least of the pieces' scores minus 10;
  and `piece`, the document of the piece with the unknown piece's ID
  (`<unk>`), or null.
- `added`: the added tokens, each `content`, `document`, and `lstrip` and
  `rstrip`, whether it takes the whitespace to its left or right with it.
  A `content` is well-formed text, not empty, and does not start with
  whitespace (Rust's `char::is_whitespace`), which a reader would not find
  where `tokenizers` does; the contents are distinct.
  The unknown piece's document and theirs are the others, each once.

**The question.** A text's pieces, and its vector, the mean of theirs in
the first `dims` dimensions, or zeros for a text of no piece. The pieces
are those Hugging Face's `tokenizers` gives, with no special tokens added,
and neither truncated nor padded; a text that is not well-formed Unicode
is refused:

1. The added tokens are found in the text as it was given, at each place
   the longest that starts there, from the start, each taking the
   whitespace before it with `lstrip` and after it with `rstrip`; the text
   between them is split as below, and each added token is one piece.
2. Each text between goes through the normalizers, `lowercase` a character
   at a time (no final sigma), and `nfkc` by the tables `tokenizers` 0.23
   has, older than Unicode 11.0: a character whose decomposition came
   later, as `㋿`, is left as it is: U+0558, U+058B–U+058C, U+209D–U+209F,
   U+32FF, U+A7F1–U+A7F4, U+AB69, U+10781–U+10785, U+10787–U+107B0,
   U+107B2–U+107BF, U+1B123–U+1B126, U+1CCD6–U+1CCF9, U+1D6A6, U+1DF95,
   U+1DFCD–U+1DFFF, U+1E030–U+1E06D, U+1F16C, U+1FBF0–U+1FBF9. Its spaces
   become the replacement, which is put in front of it unless it starts
   with one (for `always`; for `first`, only the text at the very start;
   for `never`, none), and it is cut into words before each replacement.
3. Each word is split by its highest-scoring path. From each character's
   start, in order, each piece that starts there, shortest first, becomes
   the best way to reach where it ends if nothing has reached there yet or
   it scores more than what has, strictly; where no piece of that one
   character starts there, an unknown character, with the unknown score,
   does the same. The path to the end is read back from it.
4. Nodes with the unknown piece's ID, unknown characters and the unknown
   piece itself, are one piece where they are side by side: the piece of
   their text joined if the vocabulary has one, the unknown piece if not.

`mokuji/embed` gives the IDs `tokenizers` 0.23 does on 10,034 lines, most
of them Japanese, with the model `hotchpotch/static-embedding-japanese`,
and in a file of `f32` the mean to within 10⁻⁵ (`demo/embed`).

**What a reader reads.** The scores and the header, once, when it opens
the file. Then for a text, every substring of up to `max-length` code
points of each word, looked up exactly in one round (none with the
dictionary held), and the vectors of the pieces the split chose in
another, with one before it for the payload offsets where they are in
chunks and not held. One more round where unknown nodes side by side are
looked up. A file says a `max-length` of at most 64, so that a text's
lookups are bounded by its length.
Its lookups grow with the text's length times `max-length`; its vectors,
with the pieces it has.

The vocabulary is redistributed, so the model's license and credit go in
the file's `license` and `attribution` (`SPEC.md` §6).

Open: the quantization; added tokens the normalizers apply to, which this
entry does not hold; whether to hold Unigram models only, or WordPiece too;
and a second model, since only one has been built.
