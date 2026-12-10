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
and a payload codec.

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

## Candidates

Written down from what a demo already does, and not registered until what is
listed as open is settled.

### `graph-cells`

A road network cut into geohash cells, one cell a document and a payload
block, a vertex named by its cell's document ID and its place in the cell, so
that following an edge reads the next cell by document ID, with no dictionary
in the loop (`demo/routing`; `SPEC.md` §4, payload by document ID). The demo
records `cell-precision`, `main-cell-precision` and `place-bits` in `attrs`.

Open: the payload layout of vertices and edges, which the demo and Re:Earth
Whereabouts write differently; levels; whether a hierarchy file (contraction
hierarchies, bound to its network by `SPEC.md` §6.1) is the same profile or
one of its own.

### `ivf-pq`

Approximate nearest neighbours: vectors grouped by cluster, a cluster's
vectors consecutive documents, product-quantized codes as payload, the
centroids and codebooks in an application section (`demo/vector`). A query
reads the clusters nearest it by document ID, without the dictionary. The demo
records `index=ivf-pq`, `clusters`, `code-bytes` and `align` in `attrs`.

Open: where the cluster boundaries are (the demo keeps their sizes beside the
centroids), the layout of the application section, and the distance.
