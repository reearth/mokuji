# Conformance suite

The suite is part of the specification, not part of the implementation.

Each case in `cases.toml` names a fixture, a question, the expected result, **and
the expected number of range reads**. The read count is checked the same way
the result is, because the I/O bound in `SPEC.md` §4 is the property the format
exists to provide, and a bound that is not tested is a bound that drifts.

## The fixtures

| | shape |
|---|---|
| `tiny` | A document collection: several terms per document, postings stored, payload opaque, every section raw |
| `dict` | A dictionary: one term per record, postings implied throughout, payload as delta-coded integers, every section raw |
| `dict-deflate` | `dict` again, compressed |
| `tiny-extra` | `tiny` again, with two sections this version does not define — one in the specification's range, one in the application's |
| `tiny-chunked` | `tiny` again, with a document a payload block and its payload offsets in chunks of three blocks (`SPEC.md` §5.5.1a), read as a question needs them |
| `tiny-lenient` | `tiny-extra` again, with every reserved field set, codecs no version defines on the sections a reader ignores, bytes after the section table's entries, positions packed wider than they need, and metadata with a float, a boolean and a null in `attrs` and every other CBOR type, not canonically, under a key no version defines: what a reader ignores, or reads whatever its value |
| `tiny-v0` | `tiny` again, with the magic `MOKUJIv0` that files carried before it lost its version, which a 0.x reader still reads |
| `names-delta` | A segment added to `names` later, for the collection below |
| `names` | A gazetteer for completion: each name one term under `name-list`, and a completions section with an entry for every prefix at least two terms begin with — including the byte prefixes that stop inside a character |
| `names-longer` | `names` with one byte after its last section: the same digest, another length |
| `names-companion` | A file bound to `names` (`SPEC.md` §6.1): its payload holds document IDs of `names`, and its metadata the digest and length of the `names` it was built against |
| `cover` | Polygons found by a point, under the `geohash-cover` profile (`PROFILES.md`): geohash cells as terms, labels and rings as payload, one polygon with a hole and one label with no rings |
| `cover-attrs` | `cover` again, saying the same in `attrs`, as files did before the profile registry |

```
fixtures/build_fixtures.py   builds tiny, tiny-extra, tiny-chunked, tiny-v0, tiny-lenient, dict, names,
                             names-delta, names-longer, names-companion, cover and
                             cover-attrs,
                             independently of the Rust writer, and collection.json
fixtures/collection.json     a manifest (MANIFEST.md): names, then names-delta,
                             with one document of names deleted; names-delta
                             states a region, Japan, and names states none;
                             names lists names-companion as a companion
fixtures/*.corpus.txt        the sources they are derived from
fixtures/*.mokuji             the fixtures
fixtures/*.hex               annotated hex dumps
fixtures/malformed/*.mokuji  the fixtures again, each with one rule broken
cases.toml                   query, expected result, expected read count; [[case]]
                             for term queries, [[completion]] for prefixes,
                             [[payload]] for payload by document ID, with no term;
                             [[section]] for an application's section;
                             [[pair]] for a bound file read with a source;
                             [[locate]] for the polygons holding a point;
                             [[collection]] for prefixes across a collection;
                             [[malformed]] for files a reader has to reject
```

`tiny` and `dict` are stored raw so that they can be read against the
specification by hand — and so that two writers can be compared byte for byte,
which compression makes impossible (`SPEC.md` §3.4). `dict-deflate` exists so
that decompression is exercised on the read side, where interoperability
actually matters; it is written by the Rust writer (`mokuji::write`) and kept current by a test.

## Malformed files

`SPEC.md` §8 requires a reader to reject a malformed file cleanly, and the
rules it enforces are scattered through §5. Each `[[malformed]]` case is a
fixture with one of those rules broken, by editing bytes in place, so that a
reader which does not enforce that rule accepts the file. A reader passes when
it refuses the file with its own error, on opening it or on the case's
question, rather than answering, crashing, or allocating what a forged count
asks for. `build_fixtures.py` makes them, and says for each what it broke.

A case's `refused_at` names the step where the refusal has to come: `open`,
or for a term `lookup`, `postings` or `payload`, or for a prefix `complete`.
Refused with any error at all, a file with a postings run naming a document
past the end passes in a reader that reads the run as it is and only trips
over the payload of the document that is not there. Naming the step makes
the case about the rule it broke.

Byte flips and fuzzing show that a reader survives garbage; they do not show
which rules it enforces, since a reader that checks only that its reads stay in
the file survives most of them. These cases name the rule.

## Who answers to these cases

| implementation | how |
|---|---|
| `mokuji::read` | `cargo test --test read_conformance` |
| `mokuji::manifest` | `cargo test --test manifest_conformance` — the collection cases |
| `mokuji` (`MokujiIndex`) | `cargo test --test search` — the same questions as the TypeScript reader's tests |
| `build_fixtures.py` | checks every case before writing a fixture |
| `js/` (`mokuji` on npm) | `cd js && npm test` |
| `python/` (`mokuji`) | `python3 -m unittest discover -s python/tests` — every case, read counts included, and a comparison with the TypeScript reader |
| `go/` (`github.com/reearth/mokuji/go`) | `cd go && go test ./...` — every case, read counts included, and a comparison with the Python reader |

## Why the fixtures are not built by the writer

If the Rust writer emitted them, a mistake in the writer would be mirrored by the
reader developed against it, and the two would agree with each other rather than
with the specification. `build_fixtures.py` is a second implementation, in
another language, written from the prose alone. Where the two disagree, one of
them is wrong about the specification — which is the whole point of having one.

## Regenerating

```sh
python3 fixtures/build_fixtures.py           # rebuild
python3 fixtures/build_fixtures.py --check   # verify, as CI does
MOKUJI_REGENERATE=1 cargo test                # rewrite dict-deflate.mokuji
```
