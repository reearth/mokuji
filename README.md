# Mokuji

[![Mokuji — Search, without a server. 3.1 KB of 4.5 MB, in 2 range reads](https://reearth.github.io/mokuji/img/og-en.png)](https://reearth.github.io/mokuji/)

**<https://reearth.github.io/mokuji/>** — search real Mokuji files in the
browser, and see every range read it makes.

**A cloud-optimized concordance format.** Single immutable file, bounded range
reads, no server.

*目次* — the table of contents. The part of a book that is not the book, and
that lets you open it at the right page without reading the rest. Hold a
Mokuji file's table of contents in memory and any lookup costs one range read.

Mokuji is a single-file layout for an inverted index, designed to be published
as a static object and queried directly over HTTP range requests. A search
index becomes a file you upload, not a service you operate.

> **Status: draft, version 0.1.** The format may still change incompatibly
> before 1.0. Every file names the writer and version that produced it, so a
> file can be rebuilt when that happens; pin the commit you depend on.
> [TOWARD-1.0.md](TOWARD-1.0.md) says what 1.0 will promise and what it waits on. Questions,
> measurements on your own data, and independent implementations are welcome
> as [issues](https://github.com/reearth/mokuji/issues).

## Why

Search indexes have historically required a server because they were mutable.
Once a snapshot is accepted as the unit of publication, and generations are
managed explicitly, the server stops being necessary — the same argument that
moved map tiles onto object storage.

Parts of this already exist. What has been missing is a public specification
that states an **upper bound on I/O**. A format served over range requests is
only safe to publish if the number of requests per query is bounded and
written down; without that, cost and latency are unpredictable in a way that
no amount of implementation quality fixes.

For a query of `k` terms returning `m` documents, Mokuji bounds a query at
`2k + m` range reads, plus one read on a cold start, or two where the resident
set runs past the first. That bound is in the specification, and the
conformance suite asserts it.

Two consequences fall out of the design rather than being added to it: the
term index is order-preserving, so prefix and range queries work structurally,
which suits hierarchical keys such as addresses; and the header records the
content hash of the source it was derived from, so an index is a verifiable
derivative of a source of truth rather than an opaque blob.

## Layout

```
Header, section table and the sections read      resident: tens of KB, more
whole at open (metadata, term index, offsets…)   for many documents
Term blocks           front-coded, one read per term
Postings              delta + bit-packing, one read per term,
                      or none when a term's documents fit in its entry
Payload               document ID order, block compressed
Payload offsets       in chunks, one read per chunk the first time, when
                      there are too many blocks to hold them all
```

See [SPEC.md](SPEC.md) for the byte layout, the I/O contract, and the decision
log, and [MANIFEST.md](MANIFEST.md) for collections: an index that changes, built
from files that do not.

## This repository

The reference implementation is one Rust crate, `mokuji`: the library, and
the `mokuji` command built from it with the `cli` feature. `js/`, `python/` and `go/` are readers in other
languages, with the same API.

| | Contents |
|---|---|
| `mokuji` (`src/lib.rs`) | Search a file in what a person types: `lookup`, `complete`, `search`, `rank`; `application_section`, a section an application added (SPEC.md §5.2), read whole; and `MokujiCollection`, a manifest's segments asked as one, or with `MokujiCollection::of` files already open |
| `mokuji::query` | Questions of more than one lookup: `lookup_prefix`, which falls back to the term a query runs past, and `locate`, the polygons holding a point in a file of geohash coverings (the `geohash-cover` profile); `cells_around`, the cells to look in around a point |
| `mokuji::format` | Byte layout: header, section table, codec identifiers. No I/O |
| `mokuji::codec` | Integer and string codecs used inside blocks |
| `mokuji::read` | `RangeReader` and `BlockingRangeReader`, the two ways to hand the reader bytes (an HTTP client is the caller's: see the crate docs), a `FileReader` that reads a file on disk a range at a time, and the reader for each section |
| `mokuji::write` | Deterministic writer |
| `mokuji::meta` | The metadata section, and the canonical CBOR it is written in |
| `mokuji::tokenize` | The tokenizers registered in `TOKENIZERS.md`, which a writer builds with and a reader searches with |
| `mokuji::manifest` | Collections: a manifest over several files (`MANIFEST.md`) |
| `mokuji::cli`, `src/main.rs` | The `mokuji` command, with the `cli` feature |
| `js/` (`mokuji` on npm) | The reader in TypeScript, for browsers, workers and Node, and a writer; and four engines (see [CONTRIBUTING.md](CONTRIBUTING.md#engines)): `mokuji/routing`, routes over a road network in a `graph-cells` file; `mokuji/morph`, Japanese split into words by MeCab's rules, with a dictionary in `morph-dict` and `morph-matrix` files; `mokuji/embed`, a text's vector from a static embedding model in a file of the `static-embedding` candidate (`x-static-embedding`); and `mokuji/grid`, a value at a point, such as a geoid height, from a grid in a file of the `grid-tiles` candidate (`x-grid-tiles`) |
| `python/` (`mokuji` on PyPI) | The reader in Python, with no dependencies, and a writer |
| `go/` (`github.com/reearth/mokuji/go`) | The reader in Go, and a writer |

The module boundaries follow the section boundaries in the specification,
because keeping the dictionary, the postings, and the payload from knowing
about each other is a requirement of the format and not only good practice.

## Getting started

Install the command line tool:

```sh
brew install reearth/tap/mokuji
cargo install mokuji --features cli    # or from source, with a Rust toolchain
```

and the library for your language:

```sh
npm install mokuji     # JavaScript: browsers, workers and Node
cargo add mokuji       # Rust
pip install mokuji     # Python
go get github.com/reearth/mokuji/go  # Go
```

Its input is one document per line, its text and its payload separated by a
tab:

```sh
printf 'tokyo chiyoda marunouchi\t35.681,139.767\n' >  places.tsv
printf 'tokyo chuo ginza\t35.671,139.772\n'          >> places.tsv
printf 'osaka kita umeda\t34.702,135.496\n'          >> places.tsv

mokuji build places.tsv places.mokuji
mokuji search places.mokuji tokyo chuo
```

`search` prints the matches, then what the query cost:

```
1	1.451	35.671,139.772

1 match(es), 1 shown, ranked by BM25
open:     1 read(s)
query:    2 read(s) - 1 dictionary and postings, 1 payload
bytes:    118 of 748
```

`mokuji prefix` completes a prefix, `mokuji info` shows the sections and the
metadata, and `mokuji verify places.mokuji --source places.tsv` reads the whole
file, checks it, and confirms it was built from that source. `mokuji` with no
arguments lists every command and option.

To query a file from a browser, a Cloudflare Worker or Node, serve it from
anywhere that honours `Range` requests and read it with
[`mokuji`](js) on npm. The demos below are each a complete, reproducible
example of one kind of index.

## Implementing it

[SPEC.md](SPEC.md) is meant to be enough to write a reader or a writer without
reading this code. [conformance](conformance) holds the fixtures and cases an
implementation answers to — results and the number of range reads — and a
Python builder that produces the fixtures from the specification alone,
independently of the Rust writer. The Rust crates, the TypeScript, Python and Go
readers, and that builder all pass the same cases.

## Three shapes on one layout

A geocoder, a place-name search and a full-text search differ in nearly
everything a user would notice. What counts as a term. Whether a term names one record or thousands.
What the payload means. Whether results come back ranked. What a query even
looks like — a prefix in one case, an intersection in the other.

They are the same file layout, and the two indexes here are built by the same
writer and read by the same reader:

| | Japanese addresses | PLATEAU specifications |
|---|---|---|
| Records | 1,744,962 | 2,521 |
| Terms | 1,744,962 | 23,448 |
| Tokenizer | `ja-address` | `bigram` |
| Dictionary | 863 KB (12%) | 149 KB (19%) |
| **Postings** | **0 bytes** — implied | **580 KB (74%)** |
| **Payload** | **5.99 MB (84%)** — coordinates | **52 KB (6.6%)** — section names |
| Document lengths | absent | 3.7 KB |
| Index | 7.1 MB | 785 KB |
| A query | prefix, **3 reads**, 1.1 KB | `建築物` ranked, **6 reads**, 17 KB |

A gazetteer is the third: [demo/poi](demo/poi) indexes 98,187 Japanese places
under all their names at once, with coordinates in attribute columns rather than
payload, because a place needs a name to show as well as a position to return.

All three are reproducible: [demo/addresses](demo/addresses),
[demo/poi](demo/poi), [demo/documents](demo/documents).

[demo/aozora](demo/aozora) is the collection shape at a library's size: 1,255
works of nine authors in 青空文庫, 24,659 passages of about 400 characters in a
28.7 MB file, and the landing page searches it live. `メロスは激怒した` finds
the two passages that have its every pair of characters in **14 reads** and
60 KB. [demo/classics](demo/classics) is the same in English, for the English
page: 103 books from Standard Ebooks, 62,471 passages, 35.9 MB, where `call me
ishmael` reads 8 times and 52 KB.

[demo/postal](demo/postal) is a fourth arrangement rather than a fourth shape:
postal codes and addresses in **one** dictionary, answering in both directions,
because the two key spaces sort into disjoint ranges and neither disturbs the
other's prefixes.

[demo/fuzzy](demo/fuzzy) is the same index answered loosely: character bigrams,
the **union** of the query's terms instead of their intersection, and postings
fetched for only the rarest few — which the dictionary reports before any of
them are read. `丸ノ内` finds `丸の内`, and a dropped prefecture finds the
address 94% of the time.

[demo/vector](demo/vector) is the one that looks impossible. Cluster a million
vectors and the cluster is a term, the vectors in it are its postings, and the
quantized code is the payload — which is IVF, the structure a vector database
runs. SIFT1M in **21.8 MB** against 512 MB raw, and a nearest-neighbour query in
**8 range reads**, when the reader goes from cluster to documents without the
dictionary.

[demo/embed](demo/embed) holds the model that makes such vectors. A static
embedding model is a vector for each piece of its vocabulary, and a text's is
the mean of its pieces'. A piece is a term, so a page embeds a query by
reading the pieces the query holds: a Japanese model in 9.1 MB, a query of
42 characters in 6 KB, the same pieces Hugging Face's tokenizer gives on all
of 10,034 lines. [demo/hybrid](demo/hybrid) puts the two together on JQaRA's
144,372 Wikipedia passages: a question embedded by that model, the nearest
passages from an `ivf-pq` file, and BM25 over bigrams from another, fused by
rank. Hybrid finds better than either alone, nDCG@10 0.452 against 0.388 and
0.432, from three static files and no server.

[demo/reverse](demo/reverse) takes that further and goes the other way round the
map. A geohash cell is a string whose prefixes are the cells containing it, so
*which polygon holds this point* is a term lookup: 6,021 Tokyo 町丁目 boundaries
in 2.0 MB, a point answered in 3–4 reads, and the address key alongside the
cells for 27 KB more — one file, both directions. The whole country is 231,668
boundaries in 126 MB, or 91.5 MB with coordinates rounded to a metre, a point
answered in 2 requests and 20 KB — against 8 requests and 150 KB from the same
polygons in FlatGeobuf — and each polygon keyed by the address registry's name
for it too.

[demo/routing](demo/routing) finds routes on a road network. Each geohash cell
is a document of its vertices and edges, and a vertex is named by its cell's
document ID, so following an edge into another cell reads that document's
payload directly, by ID. A route reads the cells its search reaches, a round at
a time. On Overture's roads around 和光市, main roads in coarser cells of their
own take a route from 志木 to 赤羽 from 331 rounds to 37, and 27 with the cells
around read together. Contraction hierarchies, in a second file bound to the
first, find the quickest route in 1 to 8 rounds, and the landing page searches
them live. The same layout, with contraction hierarchies in a second file, drives
across Japan in 7 to 13 rounds.

[demo/grid](demo/grid) answers with a number that is not stored anywhere: the
value at a point, interpolated from a grid. Each tile of the grid is a
document, found from the point by arithmetic. Tiles overlap by a row and a
column, so the four points around any point are in one tile. EGM2008, the
geoid of WGS84 at 2.5′ over the whole Earth, is **14.8 MB**, against 19.6 MB
as a Cloud Optimized GeoTIFF, and a point is **1 range read of about 7 KB**,
12 KB at most. The ground round Mt. Fuji, from Mapterhorn's terrain tiles at an
arcsecond, is 1.13 MB, and a point is 1 read of 1.6 KB. Every tile matches the
whole grid point by point, and so does every value interpolated from them at
3,001 points or more.

The section profiles are inverted. In the address index the postings section is
empty and payload is five sixths of the file; in the document index postings are
three quarters and payload is a fifteenth. Nothing in the format had to choose
between them.

That works because of what the format declines to decide, not because of what it
specifies:

| What differs | Where it was left |
|---|---|
| What a term is | the tokenizer: recorded, not specified |
| Whether a term names one record or many | postings, which vanish when a term names its own record |
| What the payload means | outside the specification |
| How a number in the payload is written down | declared in the file, not interpreted |
| Whether results are ranked | scoring outside; the statistics a scorer needs inside |

What both get is the same: a sorted dictionary, postings and payload that can be
located without reading anything else, provenance back to a source of truth, and
a stated bound on the number of range reads.

The full-text side is the less complete of the two. `bigram` is coarser than
morphological analysis and produces a larger dictionary; phrase queries need
`--positions`, which triples that index; and ranking is the caller's, which
is deliberate but is still work the caller has to do. See [SPEC.md](SPEC.md) §1
for where those lines are drawn and why.

### Against bleve

When a file is held whole rather than read in ranges — loaded into memory,
embedded in a binary, shipped with an application — its size is what it costs.
The PLATEAU specifications' search was moved from [bleve](https://github.com/blevesearch/bleve)
to Mokuji, and both were built from the same 2,521 sections:

| | File | gzipped |
|---|---|---|
| bleve, stored fields and term vectors (its defaults) | 14.5 MB | 9.6 MB |
| bleve, stored fields, no term vectors | 6.8 MB | 4.1 MB |
| bleve, nothing stored | 4.7 MB | 2.9 MB |
| **Mokuji, each section's text in its payload** | **1.49 MB** | — |
| Mokuji, section names only | 0.86 MB | — |

bleve with the `cjk` analyzer, which makes bigrams, and Mokuji with `bigram`.
The second row and the fourth do the same work: rank a query and show a snippet
of each result from its stored text. There Mokuji is about a fifth of the size,
and a little over a third of bleve compressed; without the text, the last row
against the third, it is under a fifth.

One corpus, measured by the people who wrote the format, so read it as an
example and not a benchmark. Nor is it a criticism of bleve, which is an index
that takes writes and serves a server, and carries what that needs. A Mokuji
file is written once and only read, which is what lets every section be packed
as tightly as it is.

## Address lookup

Forward geocoding is the case the format is shaped for, because an address is a
hierarchical key: looked up whole or by prefix, never by intersecting its parts.

```sh
cd demo/addresses
./fetch-abr.sh abr
python3 abr.py town --fullset abr/mt_town_fullset_all.csv --pos abr/pos \
  --city-pos abr/mt_city_pos_all.csv --municipalities --pos-level --out abr.tsv
mokuji build abr.tsv abr.mokuji --tokenizer ja-address --payload ints:6 \
  --attribute pos_level
mokuji prefix abr.mokuji 東京都千代田区丸の内
```

Against the 727,388 town-level addresses and municipalities of Japan's Address
Base Registry, in a 4.7 MB file, completing a prefix costs **two range reads and about 3 KB** — and
costs the same two at any file size, because a contiguous range of terms is
contiguous in every section at once. See [demo/addresses](demo/addresses) for the
measurements, the provenance chain back to the register, and what the numbers do
and do not show.

A browser reads the same kind of file in [demo/web](demo/web) — Tokyo at
residence level, 1,744,962 addresses in 8.7 MB — with a reader of 13 KB
gzipped, no WebAssembly and no bundled decompressor. That is what the choice of
deflate as the required codec buys: browsers already have it. The reader is the
[`mokuji`](js) on npm package, which a page, a Cloudflare Worker and Node all
use unchanged.

## Scope

Scoring is outside the specification. A reader returns postings and the global
statistics BM25 needs; which model to apply is a property of the corpus.
Tokenization is likewise outside it, but recorded in the metadata, so that an
index remains reproducible without the format having to choose between
morphological analysis and n-grams. [TOKENIZERS.md](TOKENIZERS.md) assigns the
identifiers used for that — including `ja-address`, which normalizes Japanese
addresses. Normalization belongs there rather than in a preprocessing script,
because it decides what a term is, and the index should record that.

What the terms and payload mean is outside it too. A file can say which
convention it follows — geohash cells as terms and polygons as payload, say —
by naming a profile from [PROFILES.md](PROFILES.md) in its metadata, with the
parameters a reader needs (`mokuji build --profile geohash-cover
--profile-param 'precisions=[5,6,7]'`). A profile changes nothing about how
the file is read; it is what lets a reader written by someone else answer the
question the file was built for.

Because the metadata names the source by content hash, `mokuji verify` can walk
a whole file, check that everything it claims about itself holds — its digest
against its contents, its token counts against its postings — and confirm that
it derives from the source it says it does.

## Developing

```sh
cargo test --all-features                             # the Rust crate, the command included
python3 conformance/fixtures/build_fixtures.py --check  # the fixtures match the spec
(cd js && npm ci && npm test)                         # the TypeScript reader
python3 -m unittest discover -s python/tests          # the Python reader
(cd go && go test ./...)                              # the Go reader
```

CI runs these, with `cargo fmt --check` and `cargo clippy`, the library
again without the `cli` feature, and a build of `tools/`.

A feature is added to the Rust crate and to the readers in TypeScript, Python
and Go together, with the same tests in each; see
[CONTRIBUTING.md](CONTRIBUTING.md).

A `v*` tag releases the command and publishes the packages; see
[RELEASING.md](RELEASING.md).

## License

Code is licensed under either of [Apache License, Version 2.0](LICENSE-APACHE)
or [MIT license](LICENSE-MIT) at your option.

The specification is [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/),
so that an independent implementation can quote it freely.

Unless you explicitly state otherwise, any contribution intentionally submitted
for inclusion in this work shall be dual licensed as above, without any
additional terms or conditions.
