# mokuji (JavaScript)

Read [Mokuji](../README.md) files over HTTP range requests, in a browser, a
Cloudflare Worker or Node. No dependencies, no WebAssembly, and no bundled
decompressor: the required codec is raw deflate, which every runtime already
has as `DecompressionStream("deflate-raw")`. About 13 KB gzipped.

It is an implementation of [SPEC.md](../SPEC.md) beside the Rust crate and the
Python reader, and answers to the same conformance cases, read counts
included.

```sh
npm install mokuji
```

## Use

```ts
import { MokujiIndex, MokujiCollection } from "mokuji";

// One file. A URL makes the reader fetch ranges itself.
const index = await MokujiIndex.open("https://example.com/places.mokuji");
const { docs, payloads, fromTable } = await index.complete("東京タ", 10);

// A collection: a manifest over several files (MANIFEST.md), restricted to a
// place so that only the files there are opened.
const collection = await MokujiCollection.open("https://example.com/world.json", undefined, {
  countries: ["JP"],
});
const found = await collection.complete("tokyo", 10);
```

The query goes through the tokenizer the file records (`TOKENIZERS.md`)
before it is looked up, so `一丁目` finds `1丁目` in a `ja-address` index.

`search` ranks by BM25, the same ranking as `mokuji search` with the same
options, and splits the query the way the file's tokenizer does — into bigrams,
for a `ja-address-bigram` index:

```ts
const fuzzy = await MokujiIndex.open("https://example.com/abr-fuzzy.mokuji");
const { results } = await fuzzy.search("和光市", { boost: "municipality" });
// results[0].payload === "埼玉県和光市|139.605693,35.781104"

// Typed wrong: any of its bigrams, the six rarest, without length normalization.
await fuzzy.search("千代田区丸乃内", { any: true, probe: 6, lengthNorm: 0 });
```

`probe` belongs with `any`: an intersection needs every term, so a probe that
leaves one out without `any` throws `MokujiError` rather than return
documents lacking the terms it did not read. A `boost` in a file without
document lengths throws too, since there are no scores to add it to.

A limit is how many come back. Zero asks for nothing and reads nothing —
`search` then matches nothing, and `rank` is what counts the matches — and a
negative limit throws `RangeError`. `lookup`'s limit counts terms, not
documents, since a term can name several; `lookupPrefix`, `complete` and a
collection's queries count documents.

`filter` keeps only the documents a function accepts, by document ID, before
ranking and before any payload is read, so that discarding a document costs no
payload. Numbered by kind, a corpus is filtered by kind with an ID range:
`{ filter: (doc) => doc < 1200 }`.

`phrase` asks for the terms at consecutive positions, in the order they were
typed, in a file that carries positions; it is tested after `filter`, at one
read per term. `rank` is the half of `search` before any payload: every
document the terms match, best first, for a caller that decides what to show
by something of its own.

```ts
await index.search("tokyo chuo", { phrase: true });
const { ranked } = await index.rank(["tokyo", "chuo"]); // [{ doc, score }, …]
```

`payloadSpan(docs)` is those documents' payload as text, the way a result
carries it. `payloadBytes(docs)` is opaque payload as stored, for a file whose
payload is binary, which text would mangle; a file of integer payload refuses
it. Whatever returns payload with its results (`search`, `complete`, `lookup`,
`lookupPrefix`, and a collection's `search`, `complete`, `candidates` and
`payloads`) takes `{ payloadAs: "bytes" }` for the same, at the reads text
costs:

```ts
const { results } = await index.search("tokyo", { payloadAs: "bytes" }); // payload: Uint8Array
await index.complete("tok", 10, { payloadAs: "bytes" });
```

The scores agree with `mokuji search`'s and the Python reader's to about
1e-12, not to the last bit. JavaScript's `Math.log` is not correctly rounded
(V8 is one unit in the last place off for about one input in seventy), so two
documents whose scores differ by less than that may come out in either order.
Every result is accompanied by `index.stats` — the range requests and bytes it
cost — and `index.attribution` / `index.license`, the credit the file states.
`index.generator` is the writer and every build parameter it records,
including any a pipeline added to check when it opens the file.

`index.generation`, `index.profile` (`{ id, params }`, the conventions from
`PROFILES.md` the file follows, or null), `index.attrs` (the
application-defined additions, or null) and `index.tokenizerParams` are read
from the metadata as well;
`decodeCbor` decodes the metadata's encoding for a section of one's own, whose
identifiers are exported as `SECTION_META` and the rest.

A section an application added with `addSection`, at an identifier from
0x8000 (SPEC.md §5.2), is read with `applicationSection(id)`: its bytes, in
one read that `index.stats` counts (no read for an empty section), or null
when the file has none by that identifier. An identifier below 0x8000 is
refused. `demo/vector` keeps the centroids and codebooks of an `ivf-pq` file
in one.

```ts
const quantizer = await index.applicationSection(0x8000); // Uint8Array | null
```

### A file bound to another

A file can name another file's documents by their IDs, and is then right only
beside the very file it was built against (SPEC.md §6.1). `index.digest` is a
file's digest, `sha2-256:<hex>` (null for a file without one), and
`index.boundTo(source)` is whether one of the file's sources states that
digest and, where the reader knows it, `source.fileLength`. Both files' digests
and metadata are held once they are open, so asking costs no read. A source
entry that states a binding carries it as `bound: { digest, length }` in
`index.sources`.

```ts
const shortcuts = await MokujiIndex.open("https://example.com/shortcuts.mokuji");
const cells = await MokujiIndex.open("https://example.com/cells.mokuji");
if (!shortcuts.boundTo(cells)) throw new Error("shortcuts built against other cells");
```

`boundTo` throws `MokujiError` for a source entry whose `digest` is not
`<algorithm>:<lowercase hex>` or that has no `length`; the file still opens.
One difference from the other languages: CBOR decodes to JavaScript numbers,
so a `length` written as a float with no fraction reads as that integer, where
the others refuse it. No writer writes one.

A file, a manifest or a query the reader refuses throws `MokujiError`
(`NoColumnError`, with its `column`, for a boost the file has no column for);
the builder throws `BuildError`. An argument no call could take throws as
JavaScript does: `TypeError` for a `payloadAs` that is neither, `RangeError`
for a negative limit or probe, or a country that is not two letters. Anything else is a bug.

### A collection

`collection.search` is the documents holding every term the query becomes,
in collection order and unranked, since scores do not compare across
segments (MANIFEST.md §3.3): `{ terms, matched, hits, payloads }` for the
first `limit`. `parseManifest` reads a manifest's JSON with the checks
opening one makes, `within` restricts it to some countries, and
`manifestToJson` writes it down byte for byte as `mokuji` does. The
`countries` `MokujiCollection.open` takes are two ASCII letters each, in
either case (`jp` is `JP`); anything else throws `RangeError`, where it would
match no region and leave out every segment that states one. `within` itself
matches codes as the manifest writes them. A segment's
`companions` are the files bound to it (MANIFEST.md §3.4), each `{ path,
content_hash, length, kind }`: no part of the collection, which never reads
them, but listed so that a client finds them. Opening one is the caller's,
who checks its `fileLength` against `length` and `boundTo` against the
segment.

`JSON.parse` cannot tell everything the Rust reader can. Two manifests it
refuses read here: an integer written as a float (`"length": 1.0`), and a key
given twice, of which the last counts. One it reads is refused here: a length
or generation above 2^53, which a JavaScript number cannot hold exactly.

```ts
const { hits, payloads } = await collection.search("tokyo", 10);
const manifest = within(parseManifest(text), ["JP"]);
```

`MokujiCollection.of(indexes, manifest)` makes a collection of files already
open, in the order given, with the checks `open` makes and no read. With a
manifest that lists them, its deletes apply; without one (`manifest` is then
`null`), every document of every file is live. A single file is asked as a
collection that way, through the same code as a manifest's segments.

```ts
const planet = MokujiCollection.of([await MokujiIndex.open("https://example.com/planet.mokuji")]);
```

### An address typed past its key

`lookupPrefix` gives the terms a prefix begins, and, when none does, the
longest term one of the readings it is given begins with, marked `within`:
the town an address typed down to its lot number is in, when the file keys
towns. Every prefix of the readings is looked up at once. A reading's
prefixes fall in one or two dictionary blocks, so the fallback costs a block
or two for each reading given: the bound in SPEC.md §4 counts terms, and does
not count these.

```ts
import { lookupPrefix } from "mokuji";

const q = index.normalize("東京都千代田区丸の内1丁目9番1号");
const hits = await lookupPrefix(index, q, 10, [q]);
// [{ term: "東京都千代田区丸の内1丁目", doc, payload, match: "within" }]
```

### Which polygon holds a point

`locate` answers from a file of geohash coverings, as `demo/reverse` builds:
each polygon a document keyed by the cells that cover it, its label and rings
as payload, and the file's `geohash-cover` profile (`PROFILES.md`) saying
how: `precisions`, `geometry` (`delta-int-1e…`), and `fields` for a label cut
at U+001F. A file with no profile is read from the `attrs` files carried
before the registry (`geohash-precisions`, `geometry`, `payload-fields`); a
file under another profile is not a covering, and is refused unless the caller
gives the precisions and scale. It looks up the point's cell at every precision at once and tests the
candidates' rings even-odd.

```ts
import { locate } from "mokuji";

const { cell, candidates, inside } = await locate(index, 35.6812, 139.7671);
// inside: [{ doc, label, fields: { KEY_CODE, … }, rings: [[[lon, lat], …]] }]
```

`geohash`, `decodeRings`, `contains`, `precisionsOf`, `scaleOf` and
`fieldsOf` are the parts it is made of.

A file keyed by geohash cells of one precision, the places in each cell say,
is asked about a point by looking in its cell and the ones around it, since a
point near an edge has neighbours across it. `cellsAround` gives those cells,
the point's own first: its cell and the eight around it, or with `nearest`
the cell and the three on the point's side of it.

```ts
import { cellsAround } from "mokuji";

cellsAround(35.6812, 139.7671, 5);       // ["xn76u", "xn76e", … 9 cells]
cellsAround(35.6812, 139.7671, 5, true); // ["xn76u", "xn76g", "xn77h", "xn775"]
```

### Reading a file on hand

Give `open` a `Blob`, and it reads a slice at a time: a file on disk is
searched without being loaded into memory, and without a network. In Node,
`openAsBlob` from `node:fs`; in a page, a `File` the user picked, or one from
the origin private file system.

```ts
import { openAsBlob } from "node:fs";

const index = await MokujiIndex.open(await openAsBlob("./postal.mokuji"));
```

```ts
const index = await MokujiIndex.open(input.files[0]);
```

`open` takes options. `residentDictionary` holds the whole term dictionary,
compressed, at one more read when opening, or none where the opening read
already reached it, after which looking a term up costs no read.
`residentPayloadOffsets`, in a file whose payload offsets are in chunks, reads
every chunk at one more read when opening, after which a query reads no chunk.
`fetch` stands in for the global one, for headers, credentials or a test;
`MokujiCollection.open` takes it too. Opening asks first for a 256th of the
file, between 16 KiB and 256 KiB, where its length is known, and for 256 KiB
where it is not, as for a URL before it answers. `expectedLength` says how long
the caller expects the file to be, as a manifest does, and sizes that first
read to it; nothing else trusts it. `MokujiCollection.open` passes each
segment's, and refuses a segment whose source does not say its length, since
the manifest's length cannot then be checked.

A URL says the file's length in its first answer, as the total of its
`Content-Range`, or by answering a range that reaches past the end of a small
file with the whole file, status 200. An answer shorter than the range asked
for is the end of the file only when the server has said the file ends
there; a server that answers without the total (`bytes 0-99/*`) and short is
refused, as a source that stopped early would be, since a file cut short
would otherwise open as whole. A range answered from anywhere but the offset
asked for is refused too. A URL is taken to name a file that does not change
(SPEC.md §3.3): a new index is published as a new file, and nothing checks
that two answers came from the same one.

```ts
const index = await MokujiIndex.open(url, {
  residentDictionary: true,
  fetch: (input, init) => fetch(input, { ...init, credentials: "include" }),
});
```

### Reading from something else

Give `open` a `Source` instead: anything with
`read(offset, length)` returning the bytes. That is how a Worker reads from an
R2 binding through its own cache, and how the tests read a file on disk.
`read` returns fewer bytes than asked only at the end of the file. A source
that knows the file's length says so as `size`, in bytes. Offsets are then
checked against it, opening reads a 256th of the file, between 16 KiB and 256
KiB, rather than the 256 KiB asked of a file whose length is not known, and a
file shorter than that first read opens. A source without a `size` cannot say
where the file ends: a short read when it is opened is refused rather than
taken to be the whole file, so it reads only files longer than the opening
read, and no collection takes it as a segment.

```ts
const source = {
  size: (await env.BUCKET.head("places.mokuji"))!.size,
  async read(offset: number, length: number) {
    const object = await env.BUCKET.get("places.mokuji", { range: { offset, length } });
    return new Uint8Array(await object!.arrayBuffer());
  },
};
const index = await MokujiIndex.open(source);
```

## Write

`MokujiBuilder` is the Rust crate's `mokuji::write`. Documents are added
first, in ID order; postings then, terms in UTF-8 byte order (which is not
JavaScript's string order) and each term's documents ascending. The writer
checks the order and owns no sort. `split` turns a document's text into terms
as a tokenizer from `TOKENIZERS.md` does.

```js
import { MokujiBuilder, encodeMetadata, split, writeParams } from "mokuji";

const options = {};
const builder = new MokujiBuilder(options);
const doc = builder.addDocument("35.671,139.772");
// ... every document, then every posting, in order
builder.addPosting("chuo", doc);

const meta = encodeMetadata({
  sources: [{ contentHash: "sha2-256:…", uri: "places.tsv" }],
  generatorParams: writeParams(options),
  tokenizerId: "space-split",
});
const file = await builder.finish(meta); // a Uint8Array
```

The metadata is the caller's to compose: it names the source the index was
derived from, which the writer never sees (SPEC.md §6). A file built against
another Mokuji file states it as a source with `bound: { digest, length }`,
the other file's `digest` and `fileLength`. A file that follows a profile
from `PROFILES.md` says so with `profile: { id, params }`, such as
`{ id: "geohash-cover", params: { precisions: [5, 6], geometry: "delta-int-1e5" } }`
for `locate`. Every file is written with a
digest of its sections (SPEC.md §5.9), computed with `crypto.subtle`. Integers past 2^53
in a payload row are given as bigints.

A column holds values from -2^52 to 2^52 - 1, a limit of this library rather
than of the format. A column is stored zigzagged, which doubles a value, and
the reader here holds a stored value in a number, exact below 2^53, so it
refuses a file with one past that rather than round it. `addColumn` refuses
such a value when it is given, so that the writer does not make a file its
own reader cannot open. The Rust, Python and Go libraries write and read the
full 64 bits; a column of 64-bit identifiers or nanosecond times built with
them opens there and not here (TOWARD-1.0.md).

The builder refuses what it is given wrongly at the call that gives it, not
at `finish`: a payload or a term that is neither text nor a `Uint8Array`, a
position that is not a non-negative integer below 2^53, and, in a build with
`positions`, a posting added by `addPosting`, without its positions, which
`addPostingAt` gives. Positions the writer made up would be matched by a
phrase query as if they were the document's own. `encodeMetadata` refuses
a source whose `contentHash` is not `<algorithm>:<lowercase hex>`, which the
Rust reader would refuse to open, and an empty `tokenizerId` or
`generatorName`, keys SPEC.md §6 requires.

Payload offsets are resident, 8 bytes a payload block read at every open,
until there are more than `chunkPayloadOffsetsAbove` blocks (8192 by
default). Past that the writer holds them in chunks of `blocksPerOffsetChunk`
blocks (16384 by default) instead, and the reader reads a chunk the first time
a query needs it and keeps it (SPEC.md §5.5.1a). A file of many small payload
blocks (a small `docsPerPayloadBlock`) then opens in one read, and a query
costs at most one round more until the chunks it needs are held.

Stored raw (`compress: false`), a file is the Rust writer's byte for byte,
and the tests rebuild the conformance fixtures to show it. Compressed, it is
deflated by the runtime's own `CompressionStream("deflate-raw")`, so the
bytes depend on the runtime: no specification of deflate fixes which of the
valid encodings a compressor emits. Such a file says the same thing and every
reader reads it; its `generator.name` is `mokuji-js`, and a rebuild is
checked on the same runtime.

## Routes over a road network

`mokuji/routing` is an engine (see
[CONTRIBUTING.md](../CONTRIBUTING.md#engines)): it writes and searches files
of the [`graph-cells`](../PROFILES.md#graph-cells) profile, a road network cut
into geohash cells, so that a route reads the part of the network it spreads
over. It is in TypeScript only, and experimental: its API may change in any
release.

```js
import { RoutingGraph, writeGraph } from "mokuji/routing";

const file = await writeGraph({
  points: [[139.7, 35.65], [139.703, 35.65] /* … */], // [lon, lat]
  edges: [
    { from: 0, to: 1, cost: 360, level: 2 }, // tenths of a second
    { from: 1, to: 0, cost: 360, level: 2 }, // a road driven both ways is two edges
    // …
  ],
  precisions: [4, 5, 6], // level 0 in geohash-4 cells, level 1 in 5, level 2 in 6
  cost: "ds",
  metadata: { sources: [{ contentHash: "sha2-256:…", uri: "…" }] },
});

const graph = await RoutingGraph.open("https://example.com/roads.mokuji");
const route = await graph.route([139.70, 35.65], [139.73, 35.68]);
// { found: true, cost, keys, line: [[lon, lat], …], edges, snapped: [m, m], ends, expanded, cellsRead, rounds }
```

Level 0 holds the roads a long route keeps to; each level after it the roads
below. The writer records `cost-per-km`, so that a search can use A*: the
least cost a kilometre any edge has, rounded down and a hair below, so that
every edge still costs at least that by another reader's arithmetic. It is
left out when that comes to 0, as when an edge between two points costs
nothing. `vertexExtra` and an edge's `extra` add the application's own
integers after the profile's, which the search ignores. `coarse:
{ precisions: [5], most: 2000 }` puts a level's vertices in one cell of the
coarser length wherever there are `most` or fewer of them in it, so that a
countryside of few paths is a few documents rather than many; a hierarchy
over such a file is neither written nor searched yet.

Each end is snapped to the nearest vertex in the cells around it, at every
level unless `snapLevels` says which. The search is A* with `cost-per-km` as
its bound, or Dijkstra without it, and reads a cell by document ID when an
edge first reaches it. With those, in the same read, come the cells around
the cell the search is stepping from (`prefetch: false` to read only what the
edges reach). Cells read stay read, for the next route, and a cell that one
search is reading is waited for by another that needs it, not read twice. An
end snaps in a coarse cell only to vertices in the cells of its level's
precision around it, as it would were there no coarse cells.

By default every level is followed everywhere, and the route is the cheapest
there is. `radius[level]` gives how far, in metres, from either end (the
point asked for, or the vertex it was snapped to) that level's edges are
followed; level 0 is followed
everywhere, whatever `radius[0]` says. `[Infinity, 10000, 3000]` keeps a long
drive to main roads between the streets at its ends, and reads far fewer
cells, at the price of a route that may cost a little more. `maxCells` gives
up after that many cells.

`within` keeps a search to the cells it lists, by document: a step into any
other is not taken, and no other is read ahead. `graph.cellsAlong(line,
metres)` gives the cells of a corridor along a line at every level (or at
the levels given third), those whose centres lie within the metres and half
a cell's diagonal of it; a segment longer than four times the metres takes
a quarter of its length instead, so a straight 20 km stretch is 5 km wide
either side. A long walk can then be searched along a drive found first,
with the corridor read in one round (`graph.load(docs)`) rather than a round
each time the search reaches a cell. The cells the ends snap in are to be
among them (`graph.cellsAround(point, level)`, at each level they snap at).

A file of another profile, or whose parameters the engine cannot use, is
refused with a `RoutingError` when the graph is made; a cell not in the
profile's form, or a key or document past the end of the file, when it is
read.

A long route spreads over many cells. Contraction hierarchies over the
network's upper levels, in a second file of the
[`graph-ch`](../PROFILES.md#graph-ch) profile bound to the first, let it
read the hierarchy's core and a few of its cells instead:

```js
import { RoutingGraph, RoutingHierarchy, writeGraph, writeHierarchy } from "mokuji/routing";

const network = await writeGraph(input);
const ch = await writeHierarchy(input, network, { levels: 2, core: 2000 });

const graph = await RoutingGraph.open("https://example.com/roads.mokuji");
const hierarchy = await RoutingHierarchy.open("https://example.com/roads-ch.mokuji", graph);
const route = await hierarchy.route([139.70, 35.65], [139.90, 35.80], { radius: [Infinity, Infinity, 3000] });
```

`levels` is how many of the network's levels, from 0, the hierarchy is over,
and `core` how many vertices are left uncontracted, which a long search reads
whole. A search through it follows the upper levels everywhere, so `radius`
gives them none, and reads the network's own cells near the ends, where it
leaves them, so `radius` has to give a finite one to each level below them.
It costs what `graph.route` finds with the same options, from the same
vertices. Over every level, the hierarchy holds every vertex and its point,
so a search snaps the ends in the 3 × 3 cells of the hierarchy's precision
around each, in the round that reads the core, and reads none of the
network's. Where those cells are not the network's, an end may snap to
another vertex than `graph.route`'s; where they hold none, and with
`snapLevels`, the network snaps the ends. A hierarchy not bound
to the network's file is refused, since its keys may be another network's.

A network may say what moves at its vertices cost
([Links and transitions](../PROFILES.md#graph-cells)): each edge names its
link, the stretch of the network it is part of, and a vertex says what a move
from one link onto another adds, or that it is not to be made (a turn a car
may not take, the time to change trains, a door one way only), and what a
sequence of such moves adds made one after another. It may also say where a
route may turn back, as at a dead end. `writeGraph` writes them from an
edge's `link`, `transitions` (`{ at, from, to, cost }`, −1 for a move not to
be made), `sequences` (`{ id, steps: [{ at, from, to }, …], cost }`) and
`turnBack` (`{ place, mask }`, a number among `vertexExtra` and its bits),
and a search keeps to them:

```js
const file = await writeGraph({
  points, precisions: [4, 5, 6], cost: "ds", metadata,
  edges: [{ from: 0, to: 1, cost: 360, level: 2, link: 1 }, { from: 1, to: 2, cost: 300, level: 2, link: 2 } /* … */],
  transitions: [{ at: 1, from: 1, to: 2, cost: -1 }], // not from link 1 onto link 2 at vertex 1
});
await graph.route(from, to);                                          // keeps to them
await graph.route(from, to, { transitions: false });                  // as if there were none
await graph.route(from, to, { transitions: { cost: (added) => added * 2 } }); // weighs what they add
await graph.route(from, to, { transitions: { turnBack: false } });    // turns back anywhere
```

`transitions.cost` is asked for each move a `t` entry names (0 included)
and each sequence made, with what the file says it adds and the vertex, and
gives what it adds for this search, or null for a move not to be made; a
move no entry names, or one the file bars, is never asked about. `links:
false` leaves the transitions out, and `turnBack: false` turning back, over
the network only: a hierarchy built over them leaves out the moves they bar,
so a search through it keeps to them always and refuses either.

What else an application adds to the payload is its own: roads a drive may
keep off, how a wheelchair gets on. A file written with such restrictions is
searched as if they were not there, unless the application gives the search
its rules, which are asked after the file's own transitions:

```js
// The state is the vertex the route came from: no turning round.
const rules = {
  start: () => -1,
  id: (came) => came,
  step(came, step) {
    if (step.kind === "level") return { state: came };
    if (step.to === came) return null;
    return { state: step.from.key };
  },
};
const route = await graph.route(from, to, { rules, snapTo: (v) => v.source === "network" && (v.number(2) & 1) === 1 });
```

`step` is asked before each step: an edge of the network, a change of level
at a vertex, or a hierarchy's edge up, down or across its core. It sees the
vertex it leaves (its level, its keys at every level, its numbers, the
application's included, and the application's keys in its cell's payload),
the edge's numbers and the application's keys of the cell the edge is in,
and answers null to refuse the step, or the state after it,
with a cost no less than the step's own, since the search's bound assumes
none is cheaper. A vertex is searched once in each state, by `id`, and the
goal is reached in any. `snapTo` keeps an end off the vertices it refuses;
a vertex's `numbers` are `n`'s in the network and `p`'s in a hierarchy,
which differ, so it says which (`source`). A rule asked at every step
reads the step's and the vertex's numbers one by one with `number(j)`, the
same as `numbers[j]` without making the array. One `step` object is changed
for each step: a rule keeps what its fields hold, never the object. The
vertices and steps a search gives are read, not copied: their arrays are made
when read, so a spread or `JSON.stringify` of one leaves them out. A route gives the network's edges
it took, `edges`, each with its ends' `points` and its numbers past the
first three (`extra`: an edge's `link`, where the file has links, then the
`extra` `writeGraph` and `writeHierarchy` write from), and where its numbers
start in its cell's `e`, `index`, for an
application that keeps more of an edge in a file of its own. A rule that knows a vertex by one key and meets it by another asks
`graph.keysOf(key)` for its keys at every level, where its cell is read.

Over a hierarchy, a step may be a shortcut, and a rule sees only its ends:
not the vertices it passes, nor the edges at its ends. Over a network with
transitions or turn-back, `writeHierarchy` leaves the vertices they are about
uncontracted, keeps a shortcut wherever they might refuse the path that
would make it needless, and gives each edge its ends (`ends`: the links it
leaves and arrives by, the vertices after its start and before its end), so
that a search through it keeps to them as one over the network does. The
application's own rules are not built in: through a hierarchy they hold
only where a shortcut hides nothing they would refuse, so a rule that may
refuse a move inside one (a turn at a vertex the file says nothing about)
needs a hierarchy the application builds for it, or a search over the
network.

A hierarchy may be built over the application's weights instead of the
network's costs (`writeHierarchy(input, file, { weigh })`: an integer no
less than an edge's cost, or null to leave it out), as a drive off
motorways leaves motorways out and weighs toll roads at five times. A search through it with levels
below needs rules that weigh those alike, and refuses without; the route's
`cost` is its weight, and each of its `edges` says its own cost.

A server answering many routes over one hierarchy reads its core once,
`await RoutingHierarchy.readCore(index)`, and gives it to each
`new RoutingHierarchy(index, graph, core)`, which then reads it neither from
the file nor from its JSON. `hierarchy.cellsNear(point, metres)` gives the
cells a search reads about an end, for an application that reads them in
the same round as its own.

A route's `line` joins its vertices straight. The line of each edge between
its ends, and what it is called, are in a third file, of the
[`graph-lines`](../PROFILES.md#graph-lines) profile (a candidate), bound to
the network's and read only for a route found, in one round:

```js
import { RoutingLines, writeLines } from "mokuji/routing";

// One for each of input.edges: the points between its ends, and its attributes.
const lines = await writeLines(input, network, [{ points: [[139.7015, 35.6505]], attributes: ["Meiji-dori", "305"] } /* … */]);

const lineFile = await RoutingLines.open("https://example.com/roads-lines.mokuji", graph);
const { line, edges } = await lineFile.follow(route.edges);
// line: [[lon, lat], …] along the roads; edges: [{ at, attributes, head }, …], at an index into line
```

A route through a hierarchy is followed as one over the network, the
hierarchy's edges told as the network's with their places (`places`, which
`writeHierarchy` writes). An edge whose line is another's the other way,
with the same attributes, names that one's rather than repeat it, unless
`writeLines(…, { reverse: false })`. What the attributes are is the
application's: strings, numbers and nulls.

`routeThrough(graph, points, options)` finds a route through several
points, the legs searched at once over the same graph (or hierarchy) and
joined: `legs`, each leg's route, and `cost`, `keys`, `line` and `edges` of
the whole, with `starts`, where each leg starts in `edges` and `line`; with
no route for a leg, `found: false` and `leg`, which. Each leg starts afresh,
so a route may turn back at a point on the way.

Its options may instead be made for each leg, and searched again where a
leg is not connected: a function given each leg's ends, its place and its
attempt (from 0), which answers the options of that search, or null to
search it no more (at attempt 0, a RangeError). A search that gives up, or
finds no vertex near an end, is not searched again, nor a leg searched
`MAX_ATTEMPTS` (8) times. `attempts` says how many times each leg was:

```js
// The streets within 3 km of the ends; then within 9 km; then no more.
const radii = [[Infinity, Infinity, 3000], [Infinity, Infinity, 9000]];
const route = await routeThrough(graph, [from, to], ({ attempt }) => (attempt < radii.length ? { radius: radii[attempt] } : null));
```

Turn-by-turn instructions are made from the line and its steps, with
nothing read: `stepsOf(line, edges)` makes a step of each edge `follow`
gives (its span of the line, its metres along it, and its name, the first
attribute, or what a function given the edge says, with anything else that
names a road as `routes`), and `instructions(line, legs)` gives a `depart`,
a `turn` where the line turns by `TURN_DEGREES` (45°) or more, a `keep` or
`continue` where the road changes without one, a `waypoint` where each leg
after the first starts, and an `arrive`: each with the road taken from
there and the metres to the next, and a turn, keep or continue with its
`direction` and `angle`. For a route through several points, each leg's
steps are `stepsOf(line, edges.slice(a, b), road, end)`, from `starts`: its
edges, and the point where the next leg starts as its `end`:

```js
import { instructions, stepsOf } from "mokuji/routing";

const told = instructions(line, [stepsOf(line, edges)]);
// [{ type: "depart", name: "Meiji-dori", metres: 420, … }, { type: "turn", direction: "left", angle: -88, … }, …]
```

## A morphological dictionary

`mokuji/morph` is an engine (see
[CONTRIBUTING.md](../CONTRIBUTING.md#engines)) for splitting Japanese into
words with a MeCab-style dictionary, IPADIC say, kept as two files: the
words, of the [`morph-dict`](../PROFILES.md#morph-dict) profile, bound to
the connection costs, of [`morph-matrix`](../PROFILES.md#morph-matrix). Both
profiles are candidates. It writes the two files and splits text with them
by MeCab's rules (`demo/morph`). It is in
TypeScript only, and experimental: its API may change in any release.

```js
import { MorphDictionary } from "mokuji/morph";

const dict = await MorphDictionary.open("https://example.com/ipadic.mokuji", "https://example.com/ipadic-matrix.mokuji");
const words = await dict.split("すもももももももものうち");
// [{ surface: "すもも", start: 0, end: 3, pos: "名詞,一般,*,*", unknown: false, extra: ["すもも", "スモモ"], … }, …]
```

Opening reads the dictionary's header. A split reads in three rounds: the
term blocks of every substring of the text a word could be, the words found,
and the matrix tiles holding the connections the lattice has; a round more
where a file's payload offsets are in chunks. Tiles read stay read, for the
next split, and so do the substrings looked up, up to 200,000. The lowest-cost
path is chosen as MeCab chooses it, equal costs included, and unknown words
are made from the characters' categories as MeCab makes them; PROFILES.md
says how. A dictionary not bound
to the matrix it is opened with is refused with a `MorphError`, as is one
whose header, words or tiles are not in the profiles' form when they are
read.

The two files are written from a dictionary already parsed:

```js
import { writeDictionary, writeMatrix } from "mokuji/morph";

const matrix = await writeMatrix({
  leftSize: 1316,
  rightSize: 1316,
  matrix: costs, // rightSize rows of leftSize: row r, column l is right ID r then left ID l
  columns: 256, // a tile's costs; leftSize, a row a tile, if left out
  metadata: { sources: [{ contentHash: "sha2-256:…" }] },
});
const words = await writeDictionary(
  {
    entries: [{ surface: "東京", left: 1293, right: 1293, cost: 3003, pos: "名詞,固有名詞,地域,一般", extra: ["東京", "トウキョウ"] } /* … */],
    categories: [{ name: "DEFAULT", invoke: false, group: true, length: 0 } /* … from char.def */],
    ranges: [[0x20, 0x20, [1]] /* … */],
    unknown: [[{ left: 5, right: 5, cost: 4769, pos: "記号,一般,*,*" }] /* … from unk.def, by category */],
    metadata: { sources: [{ contentHash: "sha2-256:…" }] },
  },
  matrix,
);
```

Parsing a dictionary's own files is the caller's: `demo/morph/build.mjs`
reads IPADIC's. The files do not depend on the order surfaces come in; a
surface's own entries keep theirs. `extra` adds the application's own values
after the profile's four. A category's characters come from `ranges`,
U+0020's included, and every category has at least one unknown-word entry.

Tiles narrower than a row read less when the left IDs a split mostly needs
come first. `dict.connections(text)` gives the connections a split of
`text` costs, reading only words; counted over sentences like those the
page will split, `leftOrder(counts)` numbers the left IDs most used first,
0 kept, and the caller renumbers the matrix's columns and every entry's
left ID by it before writing both files. `build.mjs` does that with
`--order`.

## A text as a vector

`mokuji/embed` is an engine too: it writes and reads files of the
[`static-embedding`](../PROFILES.md#static-embedding) profile candidate,
recorded as `x-static-embedding` until it is registered: a static embedding
model whose tokenizer is a SentencePiece Unigram, a piece
a document, so that a page turns a query into a vector by reading the
pieces the query holds, not the model. It gives the vector
sentence-transformers' `StaticEmbedding` does: the mean of the pieces'
vectors, split as Hugging Face's `tokenizers` splits. It is in TypeScript
only, and experimental: its API, and the profile, may change in any
release.

```js
import { StaticEmbedding } from "mokuji/embed";

const model = await StaticEmbedding.open("https://example.com/model.mokuji", {
  residentDictionary: true,
  residentPayloadOffsets: true,
});
const vector = await model.embed("3D都市モデルの建築物"); // Float32Array
const pieces = await model.tokenize("3D都市モデルの建築物");
// [{ piece: "▁", id, unknown: false }, { piece: "3", … }, …]
```

Opening reads the header and every piece's score. A text then looks up
every substring that could be a piece, in one round, and reads the vectors
of the pieces its split chose, in another; in a file of a document a block,
whose payload offsets are in chunks, a round before that for the chunks,
unless they are held. With the dictionary and the payload offsets held, as
above, the lookups cost no read and the vectors one round; with
`hotchpotch/static-embedding-japanese` at 256 dimensions in int8, opening
reads 409 KB and a text of 42 characters 6 KB (`demo/embed`). Pieces read
stay read, for the next text.

`writeEmbedding` writes such a file from a vocabulary and its vectors,
already parsed: `demo/embed/build.mjs` parses a sentence-transformers model's
`tokenizer.json` and `model.safetensors` for it. `dims` keeps the first
dimensions of each vector, as a Matryoshka model allows, and `quantization:
"int8"` stores each in a byte, scaled by its largest magnitude.

## A value on a grid

`mokuji/grid` is an engine too: it writes and reads files of the
[`grid-tiles`](../PROFILES.md#grid-tiles) profile candidate, recorded as
`x-grid-tiles` until it is registered: a regular grid of integers, a geoid
model or the height of the ground say, cut into tiles that overlap by a row and a column, a tile a
document. A point gives its tile and the tile's document ID by arithmetic,
so a value reads that one tile and never the dictionary. It interpolates
bilinearly, as japan-geoid-go's `GetHeight` does, to the same number. It is
in TypeScript only, and experimental: its API, and the profile, may change
in any release.

```js
import { GridTiles } from "mokuji/grid";

const ground = await GridTiles.open("https://example.com/fuji.mokuji");
const metres = await ground.value(138.7274, 35.3606); // NaN off the grid or where it has no value
const stored = await ground.at(445, 413); // the integer at a grid point, or null
```

Opening reads what opening any file reads. A value, or a grid point, reads
one tile, in one request, where the payload offsets are resident, as a
writer leaves them for up to 8,192 tiles: about 7 KB for a point of EGM2008
in tiles of 128 points a side, and 1.6 KB for terrain at an arcsecond in
tiles of 32 (`demo/grid`). Where a grid's columns go round the Earth
(`wrap-x`), any longitude is taken round to the grid's. The 64 tiles most
recently used stay read, decoded; `clearTiles` drops them.

`writeGrid` writes such a file from a grid of 32-bit integers, row by row
from the south, with its origin, its spacing, its tile size, and how a
stored integer becomes metres: as a power of ten (`scale`), or as
`scaleFactor` and `addOffset`. It writes the same documents and terms as
`demo/grid/tiles.py` from the same grid, and the same parameters where it is
given them as tiles.py holds them: `scaleFactor` and `addOffset` as the text
the publisher wrote, which it keeps, and `xMin` and `yMin` as the float64
tiles.py computes. Given tiles.py's generator name and version too, a small
file is the same byte for byte; a larger one may not be, where a section is
compressed, since this writer's deflate is the runtime's and Python's is
zlib at level 9.

## Install

```sh
npm install mokuji
```

The format and this API may change before 1.0, so pin the version.

## Develop

```sh
npm ci
npm test      # builds dist/, then runs the conformance cases against it
```

Commit `dist/` with any change to `src/`.
