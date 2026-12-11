# The reader beyond the conformance cases: the same checks the TypeScript
# tests make, and what is particular to reading from a path or a URL here.

import hashlib
import http.server
import os
import struct
import sys
import tempfile
import threading
import unittest
import zlib
from unittest import mock

from support import FIXTURES, BytesSource, fixture_bytes, fixture_source

from mokuji import Builder, MokujiCollection, MokujiError, MokujiIndex, WriteOptions, encode_cbor
from mokuji import Metadata as Meta
from mokuji import reader


class CountingSource(BytesSource):
    """Counts reads itself, so a count is not only the reader's word for it."""

    def __init__(self, data):
        super().__init__(data)
        self.reads = 0

    def read(self, offset, length):
        self.reads += 1
        return super().read(offset, length)


class Metadata(unittest.TestCase):
    def test_carries_the_license_and_the_credit_a_file_states(self):
        names = MokujiIndex.open(fixture_source("names"))
        self.assertEqual(names.license, "CC0-1.0")
        self.assertEqual(names.attribution, "Mokuji conformance fixtures")
        tiny = MokujiIndex.open(fixture_source("tiny"))
        self.assertIsNone(tiny.license)
        self.assertIsNone(tiny.attribution)

    def test_reads_any_value_under_a_key_it_does_not_use(self):
        # cases.toml, `tiny-lenient`: the same attrs in every reader.
        lenient = MokujiIndex.open(fixture_source("tiny-lenient"))
        self.assertEqual(lenient.attrs, {"note": None, "ratio": 0.5, "public": True})
        self.assertEqual(lenient.tokenizer_id, "space-split")

    def test_names_what_a_file_was_derived_from(self):
        tiny = MokujiIndex.open(fixture_source("tiny"))
        [source] = tiny.sources
        self.assertRegex(source.content_hash, r"^sha2-256:[0-9a-f]{64}$")
        self.assertEqual(source.uri, "conformance/fixtures/tiny.corpus.txt")
        # Neither date is required, and a file that states none says nothing.
        self.assertIsNone(source.retrieved)
        self.assertIsNone(source.modified)

    def test_names_what_wrote_a_file_and_how(self):
        generator = MokujiIndex.open(fixture_source("tiny")).generator
        self.assertEqual((generator.name, generator.version), ("build_fixtures.py", "0.1"))
        self.assertEqual(generator.params["terms_per_block"], 2)
        self.assertEqual(generator.params["payload"], "opaque")

    def test_holds_the_tokenizer_the_index_declares(self):
        self.assertEqual(MokujiIndex.open(fixture_source("dict")).tokenizer_id, "identity")
        self.assertEqual(MokujiIndex.open(fixture_source("names")).tokenizer_id, "name-list")

    def test_holds_the_profile_a_file_follows(self):
        cover = MokujiIndex.open(fixture_source("cover"))
        self.assertEqual(cover.profile.id, "geohash-cover")
        self.assertEqual(cover.profile.params["geometry"], "delta-int-1e6")
        self.assertIsNone(MokujiIndex.open(fixture_source("cover-attrs")).profile)

    def test_a_profile_without_an_id_or_a_params_map_is_malformed(self):
        def opened(profile):
            builder = Builder()
            builder.add_document(b"0")
            builder.add_posting("sea", 0)
            meta = encode_cbor(
                {
                    "generation": 1,
                    "source": [{"content_hash": "sha2-256:00"}],
                    "generator": {"name": "test", "version": "0", "params": {}},
                    "tokenizer": {"id": "identity", "params": {}},
                    "profile": profile,
                }
            )
            return MokujiIndex.open(BytesSource(builder.finish(meta)))

        # One it does not know is read past.
        self.assertEqual(opened({"id": "x-unknown", "params": {"a": 1}}).profile.id, "x-unknown")
        for profile, detail in (
            ({"params": {}}, "no id"),
            ({"id": 7, "params": {}}, "no id"),
            ("geohash-cover", "no id"),
            ({"id": "geohash-cover"}, "no params map"),
            ({"id": "geohash-cover", "params": [1]}, "no params map"),
        ):
            with self.subTest(profile):
                with self.assertRaisesRegex(MokujiError, detail):
                    opened(profile)

        # A null is a profile that says nothing, not an absent one. The writer
        # has no null to write, so the 0 it writes is made one.
        builder = Builder()
        builder.add_document(b"0")
        builder.add_posting("sea", 0)
        meta = encode_cbor(
            {
                "generation": 1,
                "source": [{"content_hash": "sha2-256:00"}],
                "generator": {"name": "test", "version": "0", "params": {}},
                "tokenizer": {"id": "identity", "params": {}},
                "profile": 0,
            }
        )
        key = encode_cbor("profile") + b"\x00"
        meta = meta.replace(key, encode_cbor("profile") + b"\xf6")
        with self.assertRaisesRegex(MokujiError, "no id"):
            MokujiIndex.open(BytesSource(builder.finish(meta)))

    def test_the_header_carries_the_statistics_scoring_needs(self):
        tiny = MokujiIndex.open(fixture_source("tiny"))
        self.assertEqual(tiny.num_docs, 4)
        self.assertEqual(tiny.sum_doclen, 8)
        self.assertEqual(tiny.doc_lengths, [2, 2, 2, 2])

    def test_holds_the_digest_a_file_states(self):
        # Checked here against the bytes, as SPEC.md §5.9 states it: the
        # header from the version to the statistics, then every other section
        # by the table, in its order. `dict-deflate` has sections stored
        # compressed, so the codec byte is not always zero.
        for name in ("names", "dict-deflate"):
            with self.subTest(name):
                data = fixture_bytes(name)
                index = MokujiIndex.open(BytesSource(data))
                self.assertRegex(index.digest, r"^sha2-256:[0-9a-f]{64}$")
                covered = hashlib.sha256(data[8:32])
                for section_id in sorted(index.sections):
                    if section_id == 0x0002:
                        continue
                    section = index.sections[section_id]
                    covered.update(struct.pack("<HBQ", section_id, section.codec, section.length))
                    covered.update(data[section.offset : section.offset + section.length])
                self.assertEqual(index.digest, "sha2-256:" + covered.hexdigest())
        self.assertTrue(any(s.codec for s in MokujiIndex.open(fixture_source("dict-deflate")).sections.values()))

    def test_a_digest_by_an_unknown_algorithm_is_no_digest(self):
        names = bytearray(fixture_bytes("names"))
        at = MokujiIndex.open(BytesSource(names)).sections[0x0002].offset
        names[at] = 2
        # And of another length, which only SHA-256's 33 bytes rule out: the
        # digest is the second entry of the table, after the metadata.
        entry = 64 + 24
        self.assertEqual(names[entry], 0x02)
        names[entry + 16 : entry + 24] = (32).to_bytes(8, "little")
        index = MokujiIndex.open(BytesSource(names))
        self.assertIsNone(index.digest)
        self.assertFalse(MokujiIndex.open(fixture_source("names-companion")).bound_to(index))

    def test_rejects_a_digest_section_stored_compressed(self):
        names = bytearray(fixture_bytes("names"))
        order = sorted(MokujiIndex.open(BytesSource(names)).sections)
        [table_offset] = struct.unpack_from("<Q", names, 32)
        names[table_offset + 24 * order.index(0x0002) + 2] = 1
        with self.assertRaisesRegex(MokujiError, "digest"):
            MokujiIndex.open(BytesSource(names))

    def test_names_the_file_it_is_bound_to(self):
        companion = MokujiIndex.open(fixture_source("names-companion"))
        names = MokujiIndex.open(fixture_source("names"))
        bound = [s.bound for s in companion.sources if s.bound is not None]
        self.assertEqual([(b.digest, b.length) for b in bound], [(names.digest, len(fixture_bytes("names")))])
        self.assertTrue(companion.bound_to(names))
        # A file bound to nothing says so in no entry.
        self.assertTrue(all(s.bound is None for s in names.sources))

    def test_a_source_that_cannot_say_its_length_is_checked_by_its_digest(self):
        class Unsized:
            def __init__(self, data):
                self.data = data

            def read(self, offset, length):
                return self.data[offset : offset + length]

        companion = MokujiIndex.open(fixture_source("names-companion"))
        names = fixture_bytes("names")
        # A source that cannot say its length cannot say where a file shorter
        # than the opening read ends, and such a file is refused rather than
        # taken to end where the read did (SPEC.md §8).
        with self.assertRaisesRegex(MokujiError, "cannot say how long the file is"):
            MokujiIndex.open(Unsized(names))
        # A longer file it reads, and the digest alone is compared, as SPEC.md
        # §6.1 allows where the length is not known: bytes after the last
        # section leave it as it is.
        padded = MokujiIndex.open(Unsized(names + bytes(300 * 1024)))
        self.assertIsNone(padded.file_length)
        self.assertTrue(companion.bound_to(padded))

    def test_a_malformed_binding_is_refused(self):
        # Opening such a file is not refused: only asking it to be bound is.
        names = MokujiIndex.open(fixture_source("names"))
        for entry in (
            {"content_hash": "sha2-256:00", "digest": names.digest},
            {"content_hash": "sha2-256:00", "digest": "not a hash", "length": 1},
            {"content_hash": "sha2-256:00", "digest": 7, "length": 1},
            # Every entry is a map (SPEC.md §6), and one that is not is malformed.
            "names.mokuji",
        ):
            with self.subTest(entry):
                builder = Builder()
                builder.add_document(b"0")
                builder.add_posting("sea", 0)
                meta = encode_cbor(
                    {
                        "generation": 1,
                        "source": [entry],
                        "generator": {"name": "test", "version": "0", "params": {}},
                        "tokenizer": {"id": "identity", "params": {}},
                    }
                )
                companion = MokujiIndex.open(BytesSource(builder.finish(meta)))
                with self.assertRaises(MokujiError):
                    companion.bound_to(names)

    def test_unrecognized_sections_are_ignored(self):
        extra = MokujiIndex.open(fixture_source("tiny-extra"))
        self.assertTrue(any(i >= 0x8000 for i in extra.sections))


def one_document_a_block(docs, above=sys.maxsize):
    """A file of `docs` documents, one to a payload block, so that its payload
    offsets, which are resident, take 8 bytes a document; or with them in
    chunks past `above` blocks."""
    # Raw: a million blocks deflated one by one would make this slow for
    # nothing it asks about.
    builder = Builder(WriteOptions(docs_per_payload_block=1, compress=False, chunk_payload_offsets_above=above))
    for doc in range(docs):
        builder.add_document(str(doc).encode())
    for doc in range(docs):
        builder.add_posting(b"all", doc)
    return builder.finish(Meta(sources=[], tokenizer_id="identity").encode())


class Reads(unittest.TestCase):
    def test_a_resident_set_that_fits_the_opening_read_costs_that_read_alone(self):
        # 12 KB of payload offsets, within the 16 KiB a reader asks for first of
        # a file whose length it knows.
        source = CountingSource(one_document_a_block(1_500))
        MokujiIndex.open(source)
        self.assertEqual(source.reads, 1)

    def test_a_resident_set_past_the_opening_read_of_its_file_costs_one_read_more(self):
        # 160 KB of payload offsets in a file of 290 KB: the opening read is a
        # 256th of a file whose length is known, at least 16 KiB, so this is
        # the rare file whose resident set is most of it.
        source = CountingSource(one_document_a_block(20_000))
        MokujiIndex.open(source)
        self.assertEqual(source.reads, 2)

    def test_a_length_the_caller_expects_sizes_the_opening_read_of_a_source_that_cannot_say_it(self):
        # A file of 290 KB, from a source that does not say its length, as a
        # URL cannot before it answers: 256 KiB of it at first, or 16 KiB of
        # it, a 256th of the file being less, when the caller says how long to
        # expect it to be, as a manifest does.
        data = one_document_a_block(20_000)
        asked = []

        class Unsized:
            def read(self, offset, length):
                asked.append(length)
                return data[offset : offset + length]

        MokujiIndex.open(Unsized(), expected_length=len(data))
        self.assertEqual(asked[0], 16 * 1024)
        # One shorter than a header is no length a file could have, and is
        # ignored.
        asked.clear()
        MokujiIndex.open(Unsized(), expected_length=10)
        self.assertEqual(asked[0], 256 * 1024)

    def test_a_short_opening_read_is_the_whole_file_only_where_the_source_says_the_file_ends_there(self):
        # SPEC.md §8: partial data would be indistinguishable from a file cut
        # short, which the Rust reader refuses to open; so does every other.
        data = one_document_a_block(50)

        class Unsized:
            def read(self, offset, length):
                return data[offset : offset + length]

        with self.assertRaisesRegex(MokujiError, "cannot say how long the file is"):
            MokujiIndex.open(Unsized())

        # A source that learns the length from its first answer may say it then.
        class Learns:
            size = None

            def read(self, offset, length):
                self.size = len(data)
                return data[offset : offset + length]

        self.assertEqual(MokujiIndex.open(Learns()).file_length, len(data))

        # One that says another length than it reads is refused.
        class Cut:
            size = len(data)

            def read(self, offset, length):
                return data[offset : min(offset + length, len(data) - 1)]

        with self.assertRaisesRegex(MokujiError, "of a file of"):
            MokujiIndex.open(Cut())

    def test_a_collection_sizes_a_url_segments_opening_read_to_the_length_its_manifest_says(self):
        data = one_document_a_block(1_500)
        with _serve(data, honour_range=True) as url:
            collection = MokujiCollection.open(_one_segment(data, len(data)), lambda path: url)
            stats = collection.segments[0].stats
            self.assertEqual((stats.requests, stats.bytes), (1, 16 * 1024))
            self.assertEqual(collection.segments[0].file_length, len(data))
            # The URL says its length in its answer, so a manifest that says
            # another is caught all the same.
            with self.assertRaisesRegex(MokujiError, "not the"):
                MokujiCollection.open(_one_segment(data, len(data) - 1), lambda path: url)

    def test_a_collection_refuses_a_url_that_does_not_say_its_length(self):
        # MANIFEST.md §2: a segment of another length is refused, so one whose
        # length nothing says is refused too, rather than taken on trust.
        data = one_document_a_block(50)
        self.assertLess(len(data), 16 * 1024)
        with _serve(data, honour_range=True, say_length=False) as url:
            with self.assertRaisesRegex(MokujiError, "its source does not say its length"):
                MokujiCollection.open(_one_segment(data, len(data)), lambda path: url)
            # Asked for more than there is, it answers short, and nothing says
            # the file ends there.
            with self.assertRaisesRegex(MokujiError, "cannot say how long the file is"):
                MokujiIndex.open(url)

    def test_a_collection_checks_a_source_against_its_manifest_only_where_the_source_says_its_length(self):
        data = one_document_a_block(1_500)
        collection = MokujiCollection.open(_one_segment(data, len(data)), lambda path: BytesSource(data))
        stats = collection.segments[0].stats
        self.assertEqual((stats.requests, stats.bytes), (1, 16 * 1024))
        with self.assertRaisesRegex(MokujiError, "not the"):
            MokujiCollection.open(_one_segment(data, len(data) - 1), lambda path: BytesSource(data))
        # One that cannot say it is refused, whatever it reads.
        large = one_document_a_block(20_000)

        class Unsized:
            def read(self, offset, length):
                return large[offset : offset + length]

        with self.assertRaisesRegex(MokujiError, "its source does not say its length"):
            MokujiCollection.open(_one_segment(large, len(large)), lambda path: Unsized())

    def test_the_opening_read_is_a_256th_of_a_file_whose_length_is_known(self):
        # A file of 8 MiB, the end of it zeros past its sections: the first
        # read asks for 32 KiB of it, between the floor of 16 KiB and the cap
        # of 256 KiB.
        data = one_document_a_block(1_500)
        data += bytes(8 * 1024 * 1024 - len(data))
        asked = []

        class Said:
            size = len(data)

            def read(self, offset, length):
                asked.append(length)
                return data[offset : offset + length]

        MokujiIndex.open(Said())
        self.assertEqual(asked[0], 32 * 1024)

    def test_a_resident_dictionary_past_what_opening_read_costs_one_read_more(self):
        # The 290 KB file again: opening reads its first 16 KiB and then the
        # rest of its offsets, and the dictionary lies past both, after the
        # postings.
        data = one_document_a_block(20_000)
        plain = CountingSource(data)
        MokujiIndex.open(plain)
        held = CountingSource(data)
        MokujiIndex.open(held, resident_dictionary=True)
        self.assertEqual(plain.reads, 2)
        self.assertEqual(held.reads, 3)

    def test_payload_bytes_is_opaque_payload_as_stored_where_payload_span_decodes_it_as_text(self):
        # Bytes that are not UTF-8: text would turn them into replacement
        # characters.
        stored = [b"\xff\x00\xc3", b"\x80"]
        builder = Builder(WriteOptions())
        for data in stored:
            builder.add_document(data)
        for doc, term in enumerate(["a", "b"]):
            builder.add_posting(term, doc, 1)
        index = MokujiIndex.open(BytesSource(builder.finish(Meta(sources=[], tokenizer_id="identity").encode())))
        self.assertEqual(index.payload_bytes([1, 0]), [stored[1], stored[0]])
        self.assertIn("\ufffd", index.payload_span([0])[0])
        # Integers are not bytes, and are refused rather than written out.
        ints = Builder(WriteOptions(ints=(1, 0)))
        ints.add_document_values([7])
        ints.add_posting("a", 0, 1)
        numbers = MokujiIndex.open(BytesSource(ints.finish(Meta(sources=[], tokenizer_id="identity").encode())))
        with self.assertRaisesRegex(MokujiError, "not opaque bytes"):
            numbers.payload_bytes([0])

    def test_payload_as_bytes_gives_what_text_gives_as_stored_at_the_same_reads(self):
        import json

        from mokuji.query import lookup_prefix

        def collection():
            manifest = json.loads((FIXTURES / "collection.json").read_text())
            sources = {s["path"]: fixture_source(s["path"].removesuffix(".mokuji")) for s in manifest["segments"]}
            return MokujiCollection.open(manifest, sources.get)

        def payloads_of(result):
            if isinstance(result, list):
                return [h if isinstance(h, (str, bytes)) else h.payload for h in result]
            if hasattr(result, "results"):
                return [r.payload for r in result.results]
            return list(result.payloads) if hasattr(result, "payloads") else list(result)

        hits = collection().complete("to").hits
        asks = {
            "search": (lambda: MokujiIndex.open(fixture_source("tiny")), lambda i, **k: i.search("tokyo", **k)),
            "complete": (lambda: MokujiIndex.open(fixture_source("names")), lambda i, **k: i.complete("to", **k)),
            "lookup": (lambda: MokujiIndex.open(fixture_source("names")), lambda i, **k: i.lookup("bl", **k)),
            "lookup_prefix": (
                lambda: MokujiIndex.open(fixture_source("names")),
                lambda i, **k: lookup_prefix(i, i.normalize("bl"), 10, **k),
            ),
            "collection complete": (collection, lambda c, **k: c.complete("to", **k)),
            "collection candidates": (collection, lambda c, **k: c.candidates("to", **k)),
            "collection search": (collection, lambda c, **k: c.search("tokyo", **k)),
            "collection payloads": (
                collection,
                lambda c, **k: c.payloads(hits, **k),
            ),
        }
        for name, (open_, ask) in asks.items():
            with self.subTest(name):
                as_text, as_bytes = open_(), open_()
                text = payloads_of(ask(as_text))
                stored = payloads_of(ask(as_bytes, payload_as="bytes"))
                self.assertTrue(text, name)
                self.assertEqual(stored, [t.encode() for t in text])
                self.assertEqual(as_bytes.stats.requests, as_text.stats.requests)
                # Anything else is refused before a read.
                before = as_bytes.stats.requests
                with self.assertRaisesRegex(ValueError, 'payload_as is "text" or "bytes"'):
                    ask(as_bytes, payload_as="utf-8")
                self.assertEqual(as_bytes.stats.requests, before)
        # Integers are not bytes, and are refused as payload_bytes refuses them.
        ints = Builder(WriteOptions(ints=(1, 0)))
        ints.add_document_values([7])
        ints.add_posting("a", 0, 1)
        numbers = MokujiIndex.open(BytesSource(ints.finish(Meta(sources=[], tokenizer_id="identity").encode())))
        self.assertEqual(numbers.search("a").results[0].payload, "7")
        with self.assertRaisesRegex(MokujiError, "not opaque bytes"):
            numbers.search("a", payload_as="bytes")

    def test_a_resident_set_of_megabytes_costs_one_read_more(self):
        # 9.6 MB of payload offsets, read in one span after the opening read,
        # however wide.
        source = CountingSource(one_document_a_block(1_200_000))
        MokujiIndex.open(source)
        self.assertEqual(source.reads, 2)

    def test_offsets_in_chunks_cost_megabytes_nothing_at_open_and_a_read_a_chunk(self):
        # The same 1,200,000 blocks with the writer's default: offsets in
        # chunks of 16,384 blocks, so what is resident is 616 bytes of chunk
        # index, and opening is the opening read alone (SPEC.md §5.5.1a).
        source = CountingSource(one_document_a_block(1_200_000, WriteOptions().chunk_payload_offsets_above))
        index = MokujiIndex.open(source)
        index.coalesce = False
        self.assertEqual(source.reads, 1)

        # Two documents in one chunk, and one in another: two chunks, three
        # blocks.
        source.reads = 0
        self.assertEqual(index.payload_span([5, 16_000, 900_000]), ["5", "16000", "900000"])
        self.assertEqual(source.reads, 5)

        # Held once read: the same chunks again cost only their blocks.
        source.reads = 0
        self.assertEqual(index.payload_span([6, 900_001]), ["6", "900001"])
        self.assertEqual(source.reads, 2)

    def test_offsets_in_chunks_held_from_open_cost_one_read_and_none_a_query(self):
        # The same file, its chunks read when opening: one read more, however
        # many chunks, and then a query reads only its blocks.
        source = CountingSource(one_document_a_block(1_200_000, WriteOptions().chunk_payload_offsets_above))
        index = MokujiIndex.open(source, resident_payload_offsets=True)
        index.coalesce = False
        self.assertEqual(source.reads, 2)
        source.reads = 0
        self.assertEqual(
            index.payload_span([5, 16_000, 900_000, 1_199_999]), ["5", "16000", "900000", "1199999"]
        )
        self.assertEqual(source.reads, 4)

    def test_rejects_payload_offsets_both_resident_and_in_chunks(self):
        # No conformance fixture has both forms (SPEC.md §5.5.1a), so one is
        # made: `tiny-chunked`'s document lengths, 0x0032, renamed 0x0031,
        # which keeps the section table in order.
        data = bytearray(fixture_bytes("tiny-chunked"))
        order = sorted(MokujiIndex.open(BytesSource(data)).sections)
        [table_offset] = struct.unpack_from("<Q", data, 32)
        at = table_offset + 24 * order.index(0x0032)
        data[at : at + 2] = (0x0031).to_bytes(2, "little")
        with self.assertRaisesRegex(MokujiError, "both resident and in chunks"):
            MokujiIndex.open(BytesSource(data))

    def test_opening_costs_one_read(self):
        source = CountingSource(fixture_bytes("tiny"))
        index = MokujiIndex.open(source)
        self.assertEqual(source.reads, 1)
        self.assertEqual(index.stats.requests, 1)

    def test_reads_a_deflated_file(self):
        # The fixtures the other implementations reproduce byte for byte are
        # stored raw, so without this decompression is never exercised.
        index = MokujiIndex.open(fixture_source("dict-deflate"))
        results = index.lookup("東京都千代田区丸の内1丁目1番1号", 10).results
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0].payload, "139.767201,35.681560")

    def test_a_prefix_range_costs_the_reads_the_specification_says(self):
        index = MokujiIndex.open(fixture_source("dict"))
        index.coalesce = False
        index.reset_stats()
        results = index.lookup("東京都千代田区丸の内", 100).results
        self.assertEqual(len(results), 3)
        # Two term blocks of two terms hold the three matches, and their
        # documents span two payload blocks. No postings: they are implied.
        self.assertEqual(index.stats.requests, 4)

        # The two payload blocks are neighbours, so a reader that coalesces
        # reads them as one.
        index.coalesce = True
        index.reset_stats()
        index.lookup("東京都千代田区丸の内", 100)
        self.assertEqual(index.stats.requests, 3)

    def test_reports_every_request(self):
        index = MokujiIndex.open(fixture_source("dict"))
        seen = []
        index.on_request = seen.append
        index.reset_stats()
        index.lookup("東京都千代田区丸の内", 100)
        self.assertEqual(len(seen), index.stats.requests)
        self.assertEqual(sum(r.length for r in seen), index.stats.bytes)


class Terms(unittest.TestCase):
    def test_range_returns_the_terms_between_two_keys_both_inclusive(self):
        index = MokujiIndex.open(fixture_source("dict"))

        def terms(low, high, limit=None):
            return [e.term.decode() for e in index.range(low, high, limit)]

        self.assertEqual(
            terms("東京都千代田区丸の内1丁目1番2号", "東京都港区赤坂1丁目1番1号"),
            ["東京都千代田区丸の内1丁目1番2号", "東京都千代田区丸の内2丁目1番1号", "東京都港区赤坂1丁目1番1号"],
        )
        # Neither end has to be a term.
        self.assertEqual(
            terms("東京都千代田区丸の内1丁目1番1号a", "東京都千代田区丸の内3"),
            ["東京都千代田区丸の内1丁目1番2号", "東京都千代田区丸の内2丁目1番1号"],
        )
        self.assertEqual(terms("東京都", "東京都千代田区丸の内9", 1), ["東京都千代田区丸の内1丁目1番1号"])
        index.reset_stats()
        self.assertEqual(terms("北海道", "千葉県"), [])
        # Both ends sort before the first block, so the resident index says
        # the range is empty without reading anything.
        self.assertEqual(index.stats.requests, 0)

    def test_exact_finds_a_term_without_completing_it(self):
        index = MokujiIndex.open(fixture_source("tiny"))
        # `tiny` is a document collection, so a term is a word.
        entry = index.exact("tokyo")
        self.assertIsNotNone(entry)
        self.assertEqual(entry.term, b"tokyo")
        self.assertIsNone(index.exact("toky"), "a proper prefix is not a term")
        self.assertIsNone(index.exact("tokyoo"), "an extension is not a term")
        self.assertIsNone(index.exact(""), "the empty string is not a term")

    def test_exact_costs_one_dictionary_read(self):
        source = CountingSource(fixture_bytes("tiny"))
        index = MokujiIndex.open(source)
        # The block a term would be in is answerable from the resident index,
        # so a term that is absent costs exactly what a term that is present
        # does.
        before = source.reads
        index.exact("tokyo")
        self.assertEqual(source.reads - before, 1)
        index.exact("nowhere")
        self.assertEqual(source.reads - before, 2)

    def test_a_term_before_every_block_costs_no_read_at_all(self):
        # `aomori` sorts before `chiyoda`, the first boundary key, so the
        # resident index settles it without touching the file (SPEC.md §5.3.2).
        index = MokujiIndex.open(fixture_source("tiny"))
        index.reset_stats()
        self.assertIsNone(index.exact("aomori"))
        self.assertEqual(index.prefix("a"), [])
        self.assertEqual(index.stats.requests, 0)
        # A prefix of the first term is not before it in that sense.
        self.assertEqual([e.term for e in index.prefix("c")], [b"chiyoda", b"chuo"])

    def test_exact_many_reads_a_shared_block_once(self):
        index = MokujiIndex.open(fixture_source("tiny"))
        index.coalesce = False
        index.reset_stats()
        found = index.exact_many(["chiyoda", "chuo", "kyoto"])
        self.assertEqual([e and e.term for e in found], [b"chiyoda", b"chuo", None])
        # `chiyoda` and `chuo` share block 0; `kyoto` would be in block 0 too.
        self.assertEqual(index.stats.requests, 1)

    def test_prefix_many_reads_each_block_once(self):
        index = MokujiIndex.open(fixture_source("dict"))
        index.coalesce = False
        index.reset_stats()
        a, b = index.prefix_many(["東京都千代田区丸の内1", "東京都千代田区丸の内"])
        self.assertEqual(len(a), 2)
        self.assertEqual(len(b), 3)
        self.assertEqual(index.stats.requests, 2)

    def test_doc_freq_and_the_postings_run_must_agree(self):
        data = bytearray(fixture_bytes("tiny"))
        index = MokujiIndex.open(BytesSource(bytes(data)))
        blocks = index.sections[0x0011]
        # The first block is `entry_count`, `first_term_id`, then the first
        # entry: a front-coded key of `chiyoda` in nine bytes, then `doc_freq`.
        at = blocks.offset + 2 + 2 + 7
        self.assertEqual(data[at], 1)
        # Claiming two documents for a postings stated as one must be caught
        # rather than trusted.
        data[at] = 2
        broken = MokujiIndex.open(BytesSource(bytes(data)))
        with self.assertRaises(MokujiError):
            broken.lookup("chiyoda")

    def test_rejects_what_is_not_a_mokuji_file(self):
        with self.assertRaises(MokujiError):
            MokujiIndex.open(BytesSource(b"PK\x03\x04" + bytes(100)))
        data = bytearray(fixture_bytes("tiny"))
        data[8] = 1
        with self.assertRaises(MokujiError):
            MokujiIndex.open(BytesSource(bytes(data)))

    def test_rejects_a_truncated_file(self):
        data = fixture_bytes("tiny")
        with self.assertRaises(MokujiError):
            MokujiIndex.open(BytesSource(data[:400]))


def _unit(payload, declared=None):
    """A compressed unit (SPEC.md §5.6): a varint length, then raw deflate."""
    deflater = zlib.compressobj(wbits=-15)
    stream = deflater.compress(payload) + deflater.flush()
    length = len(payload) if declared is None else declared
    head = bytearray()
    while True:
        head.append((length & 0x7F) | (0x80 if length > 0x7F else 0))
        length >>= 7
        if not length:
            return bytes(head) + stream


class Units(unittest.TestCase):
    # The conformance suite has a file for the trailing byte; these pin the
    # rules a fixture would have to be enormous to show.
    def test_a_unit_is_its_stream_and_nothing_after_it(self):
        self.assertEqual(reader._inflate(_unit(b"tokyo")), b"tokyo")
        with self.assertRaises(MokujiError):
            reader._inflate(_unit(b"tokyo") + b"\x00")

    def test_a_unit_may_declare_up_to_a_gibibyte_and_no_more(self):
        # Refused on its declaration, before anything is decompressed.
        with self.assertRaises(MokujiError) as refused:
            reader._inflate(_unit(b"", declared=(1 << 30) + 1))
        self.assertIn("more than this reader allocates", str(refused.exception))
        # At the bound it is the output that disagrees, not the size.
        with self.assertRaises(MokujiError) as refused:
            reader._inflate(_unit(b"", declared=1 << 30))
        self.assertIn("declared length", str(refused.exception))


class Columns(unittest.TestCase):
    def test_a_column_name_is_utf8_beyond_ascii_too(self):
        # One column of no documents: a count, the name, an exponent, and no
        # groups, since there are no values to pack.
        name = "人口".encode()
        data = bytes([1, len(name)]) + name + bytes([0])
        self.assertEqual(list(reader._decode_columns(data, 0)), ["人口"])
        with self.assertRaises(MokujiError):
            reader._decode_columns(bytes([1, 2, 0xC3, 0x28, 0]), 0)


class Search(unittest.TestCase):
    def test_ranks_as_mokuji_search_does(self):
        tiny = MokujiIndex.open(fixture_source("tiny"))

        # Scores to three places, as `mokuji search` prints them for the same
        # file.
        def rounded(r):
            return [(x.doc, f"{x.score:.3f}", x.payload) for x in r.results]

        self.assertEqual(rounded(tiny.search("tokyo chuo")), [(1, "1.050", "35.671,139.772")])
        self.assertEqual(
            rounded(tiny.search("tokyo chuo", any=True)),
            [
                (1, "1.050", "35.671,139.772"),
                (3, "0.693", "34.681,135.513"),
                (0, "0.357", "35.694,139.754"),
                (2, "0.357", "35.664,139.698"),
            ],
        )
        probed = tiny.search("tokyo chuo", any=True, probe=1)
        self.assertEqual([p.term for p in probed.probed], ["chuo"])
        self.assertEqual(probed.skipped, 1)

        self.assertEqual(tiny.search("tokyo nowhere").matched, 0)
        with self.assertRaises(ValueError):
            tiny.search("tokyo", boost="absent")

    def test_a_filter_leaves_out_documents_before_ranking(self):
        tiny = MokujiIndex.open(fixture_source("tiny"))
        even = lambda doc: doc % 2 == 0
        found = tiny.search("tokyo chuo", any=True, filter=even, limit=1)
        # Ranked as without the filter, the odd ones gone.
        self.assertEqual((found.matched, [(r.doc, f"{r.score:.3f}") for r in found.results]), (2, [(0, "0.357")]))
        self.assertEqual(tiny.search("tokyo chuo", filter=even).matched, 0)

    def test_a_probe_of_nothing_matches_nothing(self):
        # Every term left out leaves nothing to intersect, rather than an
        # error.
        tiny = MokujiIndex.open(fixture_source("tiny"))
        found = tiny.search("tokyo chuo", probe=0)
        self.assertEqual((found.matched, found.skipped, found.results), (0, 2, []))

    def test_boost_without_document_lengths_scores_nothing(self):
        index = MokujiIndex.open(fixture_source("dict"))
        plain = index.search("東京都千代田区丸の内1丁目1番1号")
        boosted = index.search("東京都千代田区丸の内1丁目1番1号", boost="importance")
        self.assertEqual([r.doc for r in boosted.results], [1])
        # Without document lengths nothing is scored, prior or not.
        self.assertEqual(plain.results[0].score, boosted.results[0].score)


class Sources(unittest.TestCase):
    def test_a_path_reads_only_what_a_query_touches(self):
        # A file of four gigabytes, sparse so that the test costs nothing: the
        # dictionary fixture, then zeros. Every byte the reader takes from it
        # goes through pread, which is counted here independently of the
        # reader's own count.
        if not hasattr(os, "pread"):
            self.skipTest("no os.pread on this platform")
        real_pread = os.pread
        taken = []

        def counting_pread(fd, length, offset):
            data = real_pread(fd, length, offset)
            taken.append(len(data))
            return data

        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "large.mokuji")
            with open(path, "wb") as f:
                f.write(fixture_bytes("dict"))
                f.truncate(4 << 30)
            with mock.patch("os.pread", counting_pread):
                with MokujiIndex.open(path) as index:
                    self.assertEqual(index.file_length, 4 << 30)
                    opened = sum(taken)
                    found = index.lookup("東京都千代田区丸の内1丁目1番1号", 10)
                    self.assertEqual(found.results[0].payload, "139.767201,35.681560")
            self.assertEqual(sum(taken), index.stats.bytes)
            # The opening guess, and a few hundred bytes for the query.
            self.assertLessEqual(opened, 256 * 1024)
            self.assertLess(sum(taken) - opened, 1024)

    def test_a_path_answers_as_any_other_source_does(self):
        expected = MokujiIndex.open(fixture_source("dict"))
        expected.reset_stats()
        want = expected.lookup("東京都千代田区丸の内", 100)
        with MokujiIndex.open(FIXTURES / "dict.mokuji") as index:
            self.assertEqual(index.file_length, len(fixture_bytes("dict")))
            index.reset_stats()
            self.assertEqual(index.lookup("東京都千代田区丸の内", 100), want)
            self.assertEqual(index.stats, expected.stats)

    def test_a_url_is_read_with_range_requests(self):
        data = fixture_bytes("names")
        with _serve(data, honour_range=True) as url:
            index = MokujiIndex.open(url)
            self.assertEqual(index.file_length, len(data))
            index.reset_stats()
            done = index.complete("bl", 2)
            self.assertEqual(done.payloads, ["Black Sea", "Black Forest"])
            self.assertEqual(index.stats.requests, 1)

    def test_a_server_that_ignores_range_is_an_error(self):
        # More than was asked for is a server that ignored the range.
        with _serve(one_document_a_block(20_000), honour_range=False) as url:
            with self.assertRaisesRegex(MokujiError, "Range"):
                MokujiIndex.open(url)

    def test_a_server_that_answers_a_small_file_whole_says_its_length_by_it(self):
        # SPEC.md §8 refuses a short read taken on its own word; a whole body,
        # status 200, is the server's word for where the file ends, so a small
        # file still opens.
        data = fixture_bytes("names")
        with _serve(data, honour_range=True, whole=True) as url:
            index = MokujiIndex.open(url)
            self.assertEqual(index.file_length, len(data))
            self.assertEqual(index.complete("bl", 2).payloads, ["Black Sea", "Black Forest"])
            with self.assertRaisesRegex(MokujiError, "not the"):
                MokujiCollection.open(_one_segment(data, len(data) - 1), lambda path: url)

    def test_a_range_answered_from_another_offset_is_refused(self):
        # However many bytes it holds: the opening read starts where it was
        # asked to, and the first read past it does not.
        data = one_document_a_block(20_000)
        with _serve(data, honour_range=True, shift=True) as url:
            index = MokujiIndex.open(url)
            with self.assertRaisesRegex(MokujiError, "answered bytes"):
                index.search("all")

    def test_a_collection_opened_by_path_checks_lengths(self):
        with MokujiCollection.open(FIXTURES / "collection.json") as collection:
            self.assertEqual(len(collection.segments), 2)
            self.assertEqual(collection.attributions, ["Mokuji conformance fixtures"])
            done = collection.complete("black", 10)
            self.assertEqual(done.payloads, ["Black Forest", "Blackpool", "Black Mountain"])
            # Ranking across segments asks every one of them.
            both = collection.candidates("black", 10)
            self.assertEqual({h.segment for h in both.hits}, {0, 1})


def _one_segment(data, length):
    """A manifest of one segment, `data`, said to be `length` bytes."""
    return {
        "mokuji_manifest": "0.1",
        "generation": 1,
        "segments": [{"path": "a.mokuji", "content_hash": "sha2-256:" + hashlib.sha256(data).hexdigest(), "length": length}],
    }


class _serve:
    """A local HTTP server for one file, honouring Range or not."""

    def __init__(self, data, honour_range, say_length=True, shift=False, whole=False):
        self.data = data
        # Answers a range that covers the whole file with all of it, status
        # 200, as some servers do.
        self.whole = whole
        self.honour_range = honour_range
        self.say_length = say_length
        # Answers every range but the first a byte further on than asked.
        self.shift = shift

    def __enter__(self):
        data, honour, total = self.data, self.honour_range, len(self.data) if self.say_length else "*"
        shift, whole = self.shift, self.whole

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                spec = self.headers.get("Range", "")
                covers = spec.startswith("bytes=0-") and int(spec.partition("-")[2]) >= len(data) - 1
                if honour and spec.startswith("bytes=") and not (whole and covers):
                    first, _, last = spec[len("bytes=") :].partition("-")
                    moved = 1 if shift and int(first) > 0 else 0
                    start, end = int(first) + moved, min(int(last) + moved, len(data) - 1)
                    body = data[start : end + 1]
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes {start}-{end}/{total}")
                else:
                    body = data
                    self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return f"http://127.0.0.1:{self.server.server_address[1]}/names.mokuji"

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()


if __name__ == "__main__":
    unittest.main()
