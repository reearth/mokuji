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
| `level-starts` | array of uint | yes | Each level's first document, one for each of `precisions`: 0 first, never decreasing |
| `local-bits` | uint | yes | The bits of a vertex key that number a vertex within its cell, 1 to 32 |
| `vertex-width` | uint | yes | Numbers a vertex takes in `n`, at least 2 |
| `edge-width` | uint | yes | Numbers an edge takes in `e`, at least 3 |
| `cost` | text | yes | The unit of an edge's cost: `ds`, tenths of a second, or `dm`, decimetres |
| `cost-per-km` | uint | no | A lower bound on the cost of a kilometre, as the crow flies, below |

A reader ignores a parameter it does not know, and does not search a file
whose parameters it cannot use: one missing or out of range, `level-starts`
not as long as `precisions`, or a `cost` it does not know. It treats a
`cost-per-km` that is not a uint as not given.

**Levels.** The network is split into levels, each edge into exactly one: level
0 holds the roads a long route keeps to, motorways and trunk roads, and each
level after it the roads below the one before. A level is cut into cells of
its precision; the geohash is the one `geohash-cover` defines. A vertex
belongs to each level that has one of its edges, and has a cell at each.

**Terms.** A cell's term is its level, as one decimal digit, then its geohash:
`0xn7`, `1xn76u`, `2xn76ur`. The documents are the cells, in the order of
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
- `r`: the documents of the cells around it at its level, up to eight, for a
  reader to read ahead.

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

## Candidates

Written down from what a demo already does, and not registered until what is
listed as open is settled.

### `graph-ch`

Contraction hierarchies over a `graph-cells` network, in a file of its own
bound to the network's (`SPEC.md` §6.1), so that a long route is searched
over a few thousand vertices and a short one reads nothing of it. Written down
from Re:Earth Whereabouts' `pipeline/drive-route/ch.ts`: cells of their own
keyed `c<geohash>`, a core document, and documents a shortcut is unpacked
from. `demo/routing` lays one out differently.

Open: everything, since only Whereabouts writes and reads this layout.

### `ivf-pq`

Approximate nearest neighbours: vectors grouped by cluster, a cluster's
vectors consecutive documents, product-quantized codes as payload, the
centroids and codebooks in an application section (`demo/vector`). A query
reads the clusters nearest it by document ID, without the dictionary. The demo
records `index=ivf-pq`, `clusters`, `code-bytes` and `align` in `attrs`.

Open: where the cluster boundaries are (the demo keeps their sizes beside the
centroids), the layout of the application section, and the distance.
