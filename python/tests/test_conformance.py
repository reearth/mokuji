# The Python reader, against the conformance suite.
#
# Every case is checked for its result and for the number of range reads it
# took, because the bound in SPEC.md §4 is the property the format exists to
# provide. The cases count block by block, so coalescing is turned off for them
# and checked separately at the end. Run with
# `python3 -m unittest discover -s python/tests` from the repository root.

import json
import struct
import unittest

from support import FIXTURES, cases, fixture_bytes, fixture_source

from mokuji import MokujiCollection, MokujiError, MokujiIndex, locate

SUITE = cases()


def open_uncoalesced(name):
    index = MokujiIndex.open(fixture_source(name))
    index.coalesce = False
    # Opening is accounted for separately: SPEC.md §4 charges the resident set
    # to a cold start, not to a query.
    index.reset_stats()
    return index


def offset_chunks(name, docs):
    """How many chunks of payload offsets hold the blocks of `docs`, in a file
    whose offsets are in chunks; none in one whose offsets are resident. The
    `c` of SPEC.md §4, read from the file as the specification lays it out
    rather than from the reader under test."""
    file = fixture_bytes(name)
    (count,) = struct.unpack_from("<I", file, 12)
    (table,) = struct.unpack_from("<Q", file, 32)
    for i in range(count):
        section_id, _, offset, _ = struct.unpack_from("<HB5xQQ", file, table + 24 * i)
        if section_id == 0x0034:
            per_block, _, per_chunk = struct.unpack_from("<III", file, offset + 4)
            return len({doc // per_block // per_chunk for doc in docs})
    return 0


def term_query(index, terms):
    """Documents holding every term exactly, with their payload.

    How the Rust reader answers a case, built from the same primitives a
    caller has here: one dictionary block per term, one postings read per term
    whose run is stored, and the payload blocks of what matched. The
    TypeScript tests run only the single-term cases, as a prefix; this runs
    them all, so a multi-term case's count is checked too.
    """
    entries = [index.exact(term) for term in terms]
    if any(entry is None for entry in entries):
        return [], []
    runs = [index.postings_span([entry])[0] for entry in entries]
    rest = [set(run.docs) for run in runs[1:]]
    docs = [doc for doc in runs[0].docs if all(doc in s for s in rest)]
    return docs, index.payload_span(docs)


class Cases(unittest.TestCase):
    def test_the_suite_is_not_empty(self):
        self.assertTrue(SUITE["case"])
        self.assertTrue(SUITE["completion"])
        self.assertTrue(SUITE["payload"])
        self.assertTrue(SUITE["pair"])
        self.assertTrue(SUITE["collection"])
        self.assertTrue(SUITE["locate"])

    def test_every_case_within_its_reads(self):
        for case in SUITE["case"]:
            with self.subTest(case["name"], fixture=case["fixture"]):
                index = open_uncoalesced(case["fixture"])
                docs, payloads = term_query(index, case["query"])
                self.assertEqual(docs, case["docs"])
                self.assertEqual(payloads, case["payloads"])

                # Resident, so asking for it must not cost a read — which is
                # checked by reading it before the count is taken.
                if "attribute" in case:
                    column = index.column(case["attribute"])
                    self.assertIsNotNone(column, f"no column '{case['attribute']}'")
                    self.assertEqual([column.values[d] for d in docs], case["values"])

                reads = index.stats.requests
                self.assertEqual(reads, case["reads"], "read count")
                # The bound is what the specification promises, and the count
                # could otherwise be updated to match a regression.
                bound = 2 * len(case["query"]) + len(case["docs"]) + offset_chunks(case["fixture"], case["docs"])
                self.assertLessEqual(reads, bound)

                # Positions are the one section a reader pays for only when it
                # asks, and asking costs exactly one more read.
                if "positions" in case:
                    entry = index.exact(case["query"][0])
                    self.assertIsNotNone(entry, "term is absent")
                    [postings] = index.postings_span([entry])
                    before = index.stats.requests
                    self.assertEqual(index.positions(entry, postings), case["positions"])
                    self.assertEqual(index.stats.requests - before, 1, "positions must cost one read")

    def test_every_single_term_case_as_a_prefix(self):
        # What the TypeScript tests run: the term as a prefix, filtered to the
        # term itself, through the index's tokenizer.
        for case in SUITE["case"]:
            if len(case["query"]) != 1:
                continue
            with self.subTest(case["name"], fixture=case["fixture"]):
                index = open_uncoalesced(case["fixture"])
                [term] = case["query"]
                found = index.lookup(term, 100)
                exact = [r for r in found.results if r.term == index.normalize(term)]
                self.assertEqual([r.doc for r in exact], case["docs"])
                self.assertEqual([r.payload for r in exact], case["payloads"])

    def test_every_completion_from_where_the_case_says(self):
        for case in SUITE["completion"]:
            with self.subTest(case["name"], fixture=case["fixture"]):
                index = open_uncoalesced(case["fixture"])
                done = index.complete(case["prefix"], case["limit"])
                self.assertEqual(done.docs, case["docs"])
                self.assertEqual(done.payloads, case["payloads"])
                self.assertEqual(done.from_table, case["from_table"])
                if done.from_table:
                    self.assertEqual(done.requests_before_payload, 0, "an entry costs no read")
                self.assertEqual(index.stats.requests, case["reads"], "read count")

    def test_payload_by_document_id(self):
        # No term: no dictionary or postings read, and one read per block the
        # documents are in (SPEC.md §4).
        for case in SUITE["payload"]:
            with self.subTest(case["name"], fixture=case["fixture"]):
                index = open_uncoalesced(case["fixture"])
                self.assertEqual(index.payload_span(case["docs"]), case["payloads"])
                self.assertEqual(index.stats.requests, case["reads"], "read count")

    def test_an_applications_section(self):
        # Read whole in one read; none for one the file does not hold; refused
        # below 0x8000 (SPEC.md §5.2).
        self.assertTrue(SUITE["section"])
        for case in SUITE["section"]:
            with self.subTest(case["name"], fixture=case["fixture"]):
                index = MokujiIndex.open(fixture_source(case["fixture"]))
                index.reset_stats()
                if case.get("refused", False):
                    with self.assertRaisesRegex(MokujiError, "not an application's"):
                        index.application_section(case["id"])
                else:
                    got = index.application_section(case["id"])
                    self.assertEqual(got is not None, case.get("found", True))
                    if "text" in case:
                        self.assertEqual(got, case["text"].encode())
                self.assertEqual(index.stats.requests, case["reads"], "read count")

    def test_a_bound_file_holds_only_with_its_source(self):
        # Both files' resident sets hold what the check compares, so it reads
        # nothing once they are open (SPEC.md §6.1).
        for case in SUITE["pair"]:
            with self.subTest(case["name"], fixture=case["fixture"], source=case["source"]):
                index = open_uncoalesced(case["fixture"])
                source = open_uncoalesced(case["source"])
                self.assertEqual(index.bound_to(source), case["holds"])
                self.assertEqual(index.stats.requests + source.stats.requests, case["reads"], "read count")

    def test_a_point_is_located_from_what_the_file_declares(self):
        # The polygons holding a point, in a file of geohash coverings
        # (PROFILES.md, `geohash-cover`), declared by the profile or, in an
        # older file, by `attrs`; the two are answered the same.
        for case in SUITE["locate"]:
            with self.subTest(case["name"], fixture=case["fixture"]):
                index = open_uncoalesced(case["fixture"])
                found = locate(index, case["lat"], case["lon"])
                self.assertEqual(found.cell, case["cell"])
                self.assertEqual(found.candidates, case["candidates"])
                self.assertEqual([p.label for p in found.inside], case["inside"])
                self.assertEqual(index.stats.requests, case["reads"], "read count")

    def test_every_collection_case(self):
        for case in SUITE["collection"]:
            with self.subTest(case["name"]):
                manifest = json.loads((FIXTURES / f"{case['manifest']}.json").read_text())
                sources = {s["path"]: fixture_source(s["path"].removesuffix(".mokuji")) for s in manifest["segments"]}
                collection = MokujiCollection.open(manifest, sources.get, countries=case.get("countries"))
                for segment in collection.segments:
                    segment.coalesce = False
                collection.reset_stats()
                done = collection.complete(case["prefix"], case["limit"])
                self.assertEqual([h.segment for h in done.hits], case["segments"])
                self.assertEqual([h.doc for h in done.hits], case["docs"])
                self.assertEqual(done.payloads, case["payloads"])
                self.assertEqual(collection.stats.requests, case["reads"], "read count")

    def test_coalescing_never_costs_more_than_the_cases_say(self):
        fewer = 0
        for case in SUITE["case"]:
            with self.subTest(case["name"]):
                index = MokujiIndex.open(fixture_source(case["fixture"]))
                index.reset_stats()
                docs, payloads = term_query(index, case["query"])
                self.assertEqual(docs, case["docs"])
                self.assertEqual(payloads, case["payloads"])
                self.assertLessEqual(index.stats.requests, case["reads"])
                fewer += index.stats.requests < case["reads"]
        for case in SUITE["completion"]:
            with self.subTest(case["name"]):
                index = MokujiIndex.open(fixture_source(case["fixture"]))
                index.reset_stats()
                done = index.complete(case["prefix"], case["limit"])
                self.assertEqual(done.docs, case["docs"])
                self.assertEqual(done.payloads, case["payloads"])
                self.assertLessEqual(index.stats.requests, case["reads"])
                fewer += index.stats.requests < case["reads"]
        for case in SUITE["payload"]:
            with self.subTest(case["name"]):
                index = MokujiIndex.open(fixture_source(case["fixture"]))
                index.reset_stats()
                self.assertEqual(index.payload_span(case["docs"]), case["payloads"])
                self.assertLessEqual(index.stats.requests, case["reads"])
                fewer += index.stats.requests < case["reads"]
        # Payload blocks next to one another are common in the fixtures, so
        # some case has to come out cheaper, or coalescing is not happening.
        self.assertGreater(fewer, 0)


if __name__ == "__main__":
    unittest.main()


def refused_at(case):
    """Opens a malformed fixture and asks the case's question, step by step,
    and returns the step that refused it — `open`, `lookup`, `postings`,
    `payload` or `complete`, as `refused_at` names them — with what it
    raised, or None when every step answered. Columns are decoded when the
    file is opened, so an attribute case asks nothing more."""

    def step(name, run):
        try:
            return run(), None
        except Exception as error:  # what the caller checks, by its type
            return None, (name, error)

    index, refused = step("open", lambda: MokujiIndex.open(fixture_source(case["fixture"])))
    if refused:
        return refused
    if "query" in case:
        entry, refused = step("lookup", lambda: index.exact(case["query"]))
        if refused or entry is None:
            return refused
        postings, refused = step("postings", lambda: index.postings_span([entry]))
        if refused:
            return refused
        return step("payload", lambda: index.payload_span(postings[0].docs))[1]
    if "prefix" in case:
        return step("complete", lambda: index.complete(case["prefix"], case["limit"]))[1]
    return None


class Malformed(unittest.TestCase):
    def test_every_malformed_file_is_rejected_cleanly(self):
        # Rejected with the reader's own error, which is what SPEC.md §8 means
        # by failing cleanly: an IndexError or a struct.error would be the
        # reader tripping over the file rather than refusing it. Where the case
        # says, at the step it says, so that a rule let through and caught by
        # another later on is not taken for the rule enforced.
        self.assertTrue(SUITE["malformed"])
        for case in SUITE["malformed"]:
            with self.subTest(case["name"], rule=case["rule"]):
                refused = refused_at(case)
                self.assertIsNotNone(refused, "accepted")
                at, error = refused
                self.assertIsInstance(error, MokujiError, f"{type(error).__name__}: {error}")
                if "refused_at" in case:
                    self.assertEqual(at, case["refused_at"], str(error))
