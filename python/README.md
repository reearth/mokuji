# mokuji (Python)

Read [Mokuji](../README.md) files a range at a time, from a path, a URL or any
source of bytes. Pure standard library: `zlib` for the required raw deflate,
`urllib` for range requests, nothing to install beside it.

It is the fourth implementation of [SPEC.md](../SPEC.md), after the Rust
crates, the Python fixture builder and the [TypeScript reader](../js), whose
API it follows with Python names. It answers to the same conformance cases,
read counts included.

> Installed from git rather than PyPI while the format is a draft (below).

## Use

```python
from mokuji import MokujiIndex, MokujiCollection

# One file. A URL makes the reader fetch ranges itself.
index = MokujiIndex.open("https://example.com/places.mokuji")
done = index.complete("東京タ", 10)  # .docs, .payloads, .from_table

# A collection: a manifest over several files (MANIFEST.md), restricted to a
# place so that only the files there are opened.
collection = MokujiCollection.open("https://example.com/world.json", countries=["JP"])
found = collection.complete("tokyo", 10)
```

The query goes through the tokenizer the file records (`TOKENIZERS.md`)
before it is looked up, so `一丁目` finds `1丁目` in a `ja-address` index.

`search` ranks by BM25, the same ranking as `mokuji search` with the same
options, and splits the query the way the file's tokenizer does — into bigrams,
for a `ja-address-bigram` index:

```python
fuzzy = MokujiIndex.open("https://example.com/abr-fuzzy.mokuji")
hits = fuzzy.search("和光市", boost="municipality")
# hits.results[0].payload == "埼玉県和光市|139.605693,35.781104"

# Typed wrong: any of its bigrams, the six rarest, without length normalization.
fuzzy.search("千代田区丸乃内", any=True, probe=6, length_norm=0)
```

`probe` belongs with `any`: an intersection needs every term, so a probe that
leaves one out without `any` raises `MokujiError` rather than return
documents lacking the terms it did not read. A `boost` in a file without
document lengths raises too, since there are no scores to add it to.

A limit is how many come back. Zero asks for nothing and reads nothing —
`search` then matches nothing, and `rank` is what counts the matches — and a
negative limit raises `ValueError`. `lookup`'s limit counts terms, not
documents, since a term can name several; `lookup_prefix`, `complete` and a
collection's queries count documents.

`filter` keeps only the documents a function accepts, by document ID, before
ranking and before any payload is read, so that discarding a document costs no
payload. Numbered by kind, a corpus is filtered by kind with an ID range:
`filter=lambda doc: doc < 1200`.

`phrase=True` keeps only the documents where the terms occur at consecutive
positions, in the order typed, at one more read per term; the file must carry
positions. With `probe`, the terms read are tested at their places in the
query. `rank(terms, ...)` is the half of a search before the payload: every
document matched, best first, with what finding them read, for a caller that
decides itself which payloads to fetch.

```python
tiny.search("tokyo chuo", phrase=True)  # "tokyo chuo", not "chuo … tokyo"
tiny.rank(["tokyo", "chuo"]).ranked     # [Scored(doc=1, score=1.04…)]
```

`payload_span(docs)` is those documents' payload as text, the way a result
carries it. `payload_bytes(docs)` is opaque payload as stored, for a file whose
payload is binary, which text would mangle; a file of integer payload refuses
it. `search`, `complete`, `lookup`, `lookup_prefix` and a collection's
`search`, `complete`, `candidates` and `payloads` take `payload_as="bytes"` to
give their payloads so, at the reads text costs.

An attribute column the file does not carry raises `NoColumnError`, a
`MokujiError` and, as before, a `ValueError`.

The scores agree with `mokuji search`'s and the TypeScript reader's to about
1e-12, not to the last bit. JavaScript's `Math.log` is not correctly rounded,
and Python's is, so two documents whose scores differ by less than that may
come out in either order between the two.

Every result is accompanied by `index.stats` — the range requests and bytes it
cost since opening or `reset_stats()` — and `index.attribution` /
`index.license`, the credit the file states. `index.generator` is the writer
and every build parameter it records, including any a pipeline added to check
when it opens the file. `index.profile` is the profile the file follows
(`PROFILES.md`), a `Profile` with its `id` and `params`, or None; a profile
without an id or a params map makes the file malformed, and one this reader
does not know is read past. `index.generation`, `index.attrs` (the
application's additions, None when there are none) and `index.tokenizer_params`
are the rest of what the metadata says, and `index.meta` all of it; `decode_cbor` decodes
other CBOR the same way.

A section an application added with `add_section`, at an identifier from
0x8000 (SPEC.md §5.2), is read with `index.application_section(section_id)`:
its bytes, in one read that `index.stats` counts (no read for an empty
section), or None when the file has none by that identifier: an empty
section is `b""`, which is falsy too. An identifier below 0x8000 raises `MokujiError`.
`demo/vector` keeps the centroids and codebooks of an `ivf-pq` file in one.

### A file bound to another

A file can name another file's documents by their IDs, and is then right only
beside the very file it was built against (SPEC.md §6.1). `index.digest` is a
file's digest (SPEC.md §5.9) as `sha2-256:<hex>`, or None for a file written
before files had one or with an algorithm this reader does not know. A source entry in `index.sources` that binds the file
carries `bound`, a `Bound` with the source's `digest` and `length`.
`index.bound_to(source)` says whether a file may be read with `source`, an
open `MokujiIndex`: whether one of its entries states `source`'s digest, and
its length where `source` can say it. Both are resident, so asking costs no
read.

```python
from mokuji import MokujiIndex

names = MokujiIndex.open("names.mokuji")
shortcuts = MokujiIndex.open("names-companion.mokuji")
if not shortcuts.bound_to(names):
    raise ValueError("built against another names.mokuji")
```

An entry with a `digest` that is not `<algorithm>:<hex>`, or without a
`length`, opens, with `bound` `None`; `bound_to` raises `MokujiError` for it,
as Rust's `Index::bound_to` does. Rust's `MokujiIndex`, which decodes the
metadata into types, refuses the file when it opens it.

### A collection

`collection.search(query, limit)` is every live document holding every term,
in collection order — segments in manifest order, documents in each
segment's — with no ranking, since that needs a score the segments share.

`parse_manifest(text)` reads and checks a manifest as the Rust crate does,
refusing a version it does not implement, an empty collection, a content hash
that is not `<algorithm>:<hex>`, deletes out of order and regions that are not
ISO 3166-1 alpha-2 codes; `MokujiCollection.open` checks a manifest the same
way. `within(manifest, countries)` restricts it to a place, and
`manifest_to_json(manifest)` writes it as the Rust crate writes it, byte for
byte. The `countries` `MokujiCollection.open` takes are two ASCII letters
each, in either case (`jp` is `JP`); anything else raises `ValueError`, where
it would match no region and leave out every segment that states one.
`within` itself matches codes as the manifest writes them.

`MokujiCollection.of(indexes, manifest=None)` makes a collection of files
already open, in the order given, with the checks `open` makes and no read.
With a manifest that lists them, its deletes apply; without one (`manifest`
is then `None`), every document of every file is live. A single file is asked
as a collection that way, through the same code as a manifest's segments.

```python
planet = MokujiCollection.of([MokujiIndex.open("https://example.com/planet.mokuji")])
```

A segment's `companions` are the files bound to it (MANIFEST.md §3.4), each a
dict of `path`, `content_hash`, `length` and `kind`; a manifest whose
companion has an empty path or kind, or a content hash that is not
`<algorithm>:<hex>`, is refused. A companion is no part of the collection:
`MokujiCollection` opens and queries the segments alone. A caller that opens
one checks its length against `length` and calls `bound_to` with its segment.

```python
from mokuji import manifest_to_json, parse_manifest, within

manifest = parse_manifest(open("world.json").read())
japan = within(manifest, ["JP"])
open("japan.json", "w").write(manifest_to_json(japan))
```

### An address typed past its key

`lookup_prefix` gives the terms a prefix begins, and, when none does, the
longest term one of the readings it is given begins with, marked `within`:
the town an address typed down to its lot number is in, when the file keys
towns. Every prefix of the readings is looked up at once. A reading's
prefixes fall in one or two dictionary blocks, so the fallback costs a block
or two for each reading given: the bound in SPEC.md §4 counts terms, and does
not count these.

```python
from mokuji import lookup_prefix

q = index.normalize("東京都千代田区丸の内1丁目9番1号")
hits = lookup_prefix(index, q, 10, [q])
# [PrefixHit(term="東京都千代田区丸の内1丁目", doc=…, payload=…, match="within")]
```

### Which polygon holds a point

`locate` answers from a file of geohash coverings, as `demo/reverse` builds:
each polygon a document keyed by the cells that cover it, its label and rings
as payload, and the file's `geohash-cover` profile (`PROFILES.md`) saying how:
its `precisions`, its `geometry` (`delta-int-1e…`), and `fields` for a label
cut at U+001F. A file with no profile may say the same in `attrs`, as files
did before the registry (`geohash-precisions`, `geometry`, `payload-fields`);
a file following another profile is not read as one. It looks up the point's cell at every precision at once and tests the
candidates' rings even-odd.

```python
from mokuji import locate

found = locate(index, 35.6812, 139.7671)
# found.inside: [Polygon(doc=…, label=…, fields={"KEY_CODE": …}, rings=[[(lon, lat), …]])]
```

`geohash`, `decode_rings`, `contains`, `precisions_of`, `scale_of` and
`fields_of` are the parts it is made of.

A file keyed by geohash cells of one precision, the places in each cell say,
is asked about a point by looking in its cell and the ones around it, since a
point near an edge has neighbours across it. `cells_around` gives those cells,
the point's own first: its cell and the eight around it, or with `nearest`
the cell and the three on the point's side of it.

```python
from mokuji import cells_around

cells_around(35.6812, 139.7671, 5)                # ["xn76u", "xn76e", … 9 cells]
cells_around(35.6812, 139.7671, 5, nearest=True)  # ["xn76u", "xn76g", "xn77h", "xn775"]
```

### Reading a file on hand

Give `open` a path, and it reads with positional reads: a file of gigabytes is
searched without being loaded, and costs what a query touches.

```python
with MokujiIndex.open("postal.mokuji") as postal:
    postal.lookup("1000005", 10)
```

A file already in memory is a `BytesSource`. `resident_dictionary=True` holds
the whole term dictionary as stored, at one more read when opening, or none
where the opening read already reached it, and then a term lookup costs no
read at all (SPEC.md §4.2):

```python
index = MokujiIndex.open(BytesSource(data), resident_dictionary=True)
```

`resident_payload_offsets=True` does the same for a file whose payload offsets
are in chunks (SPEC.md §5.5.1a): every chunk at one more read when opening,
and then a query reads no chunk.

Opening asks first for a 256th of the file, between 16 KiB and 256 KiB, where
its length is known, and for 256 KiB where it is not, as for a URL before it
answers. `expected_length` says how long the caller expects the file to be, as
a manifest does, and sizes that first read to it; nothing else trusts it.
`MokujiCollection.open` passes each segment's, and refuses a segment whose
source does not say its length, since the manifest's length cannot then be
checked.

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

### Reading from something else

Give `open` any object with `read(offset, length)` returning the bytes — an
object store client, a cache in front of one. A `size` attribute, if it has
one, lets the reader check offsets against the file's length, and opens a
file shorter than the opening read; it is read again after the first read, so
a source that learns the length from its first answer may set it then. `read`
returns fewer bytes than asked only at the end of the file. A source without
a `size` cannot say where the file ends: a short read when it is opened is
refused rather than taken to be the whole file, so it reads only files longer
than the opening read, and no collection takes it as a segment.

```python
class Bucket:
    size = s3.head_object(Bucket="b", Key="places.mokuji")["ContentLength"]

    def read(self, offset, length):
        return s3.get_object(Bucket="b", Key="places.mokuji",
                             Range=f"bytes={offset}-{offset + length - 1}")["Body"].read()

index = MokujiIndex.open(Bucket())
```

## Write

`Builder` is the Rust crate's `mokuji::write`. Documents are added first, in
ID order; postings then, terms in byte order and each term's documents
ascending. The writer checks the order and owns no sort. `split` turns a
document's text into terms as a tokenizer from `TOKENIZERS.md` does.

```python
from mokuji import Builder, Metadata, Provenance, WriteOptions, split

options = WriteOptions()
builder = Builder(options)
doc = builder.add_document("35.671,139.772")
# ... every document, then every posting, in order
builder.add_posting("chuo", doc)

meta = Metadata(
    sources=[Provenance("sha2-256:…", "places.tsv", None, None)],
    generator_params=options.params(),
    tokenizer_id="space-split",
)
data = builder.finish(meta.encode())
```

The metadata is the caller's to compose: it names the source the index was
derived from, which the writer never sees (SPEC.md §6). A file built against
another Mokuji file names it with a `Bound` of that file's digest and length,
which `bound_to` then checks:

```python
from mokuji import Bound

names = MokujiIndex.open("names.mokuji")
built_against = Provenance(
    "sha2-256:…", "names.mokuji", None, None, Bound(names.digest, names.file_length)
)
```

A file that follows a profile from `PROFILES.md` says so with `profile`, a dict
of its `id` and `params`; `Metadata` raises `BuildError` for one without a text
id or a params dict:

```python
meta = Metadata(
    sources=[…],
    tokenizer_id="space-split",
    profile={"id": "geohash-cover", "params": {"precisions": [5, 6], "geometry": "delta-int-1e5"}},
)
```

Every file gets a digest section (SPEC.md §5.9), written after the metadata.

The builder raises `BuildError` for what it is given wrongly at the call that
gives it, not at `finish`: a payload or a term that is neither text nor
bytes-like (`bytes()` would take an integer as that many zero bytes), a
position that is not an integer from 0 to 2^64 - 1, and, with
`positions=True`, a posting added by `add_posting`, without its positions,
which `add_posting_at` gives. Positions the writer made up would be matched by
a phrase query as if they were the document's own. `Metadata.encode` raises it
for a source whose `content_hash` is not `<algorithm>:<lowercase hex>`, which
the Rust reader would refuse to open, and for an empty `tokenizer_id` or
`generator_name`, keys SPEC.md §6 requires.

Payload is stored `docs_per_payload_block` documents to a block (64 by
default). A file of more than `chunk_payload_offsets_above` blocks (8,192 by
default) holds where its blocks are in chunks of `blocks_per_offset_chunk`
(16,384), read the first time a query reaches each, rather than resident, so
that opening it does not read 8 bytes a block (SPEC.md §5.5.1a). The reader
reads both forms and keeps a chunk once read.

Stored raw (`compress=False`), a file is the Rust writer's byte for byte, and
the tests rebuild the conformance fixtures to show it. Compressed with zlib,
it is not, since no specification of deflate fixes which of the valid
encodings a compressor emits; it says the same thing, every reader reads it,
and this writer reproduces it, which is what SPEC.md §3.4 asks. Its
`generator.name` is `mokuji-python`, so that a rebuild is checked against the
writer that made it.

## Install

```sh
pip install mokuji
```

The format and this API may change before 1.0, so pin the version.

## Develop

From the repository root:

```sh
python3 -m unittest discover -s python/tests
```

The tests run the conformance cases from `conformance/`, and, when `node` and
a built `js/dist` are present, ask the TypeScript reader the same questions
and compare the answers.

## Where it differs from the TypeScript reader

- A term that sorts before the first block is absent without a read
  (SPEC.md §5.3.2), as it is in the Rust reader; so is a prefix or a range
  that nothing in the dictionary can begin with or fall in.
- It checks what SPEC.md says a reader must: varints of at most ten bytes, a
  strictly increasing term index, offsets inside their sections, a postings
  run's count against its entry's `doc_freq`, and `HAS_POSITIONS` only with
  `HAS_FREQS`.
- `ja-address` strips `White_Space`, as the Rust tokenizer does; JavaScript's
  `trim` differs on U+0085 and U+FEFF.
- Requests are made one after another, not at once.
- `MokujiCollection.manifest` is the checked copy of the manifest, with only
  the keys MANIFEST.md defines: an unknown key is dropped, `deletes` is always
  a list, `region` is None when the segment states none, and `companions` is
  always a list.
