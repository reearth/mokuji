# lookup_prefix and locate, against the conformance fixtures and a file of
# geohash coverings built here: the checks js/test/query.test.js makes.

import unittest

from support import BytesSource, fixture_source

from mokuji import (
    Builder,
    Metadata,
    MokujiError,
    MokujiIndex,
    Provenance,
    WriteOptions,
    cells_around,
    contains,
    decode_rings,
    fields_of,
    geohash,
    locate,
    lookup_prefix,
    precisions_of,
    scale_of,
)

MARUNOUCHI = "東京都千代田区丸の内1丁目1番1号"


def dictionary():
    return MokujiIndex.open(fixture_source("dict"))


def encode_rings(rings):
    """Rings as delta-int-1e5: the first vertex, then differences, unclosed."""
    parts = []
    for ring in rings:
        ints = [(round(x * 1e5), round(y * 1e5)) for x, y in ring]
        values = []
        for i, (x, y) in enumerate(ints):
            dx, dy = (x - ints[i - 1][0], y - ints[i - 1][1]) if i else (x, y)
            values += [str(dx), str(dy)]
        parts.append(",".join(values))
    return ";".join(parts)


def square(x0, y0, x1, y1):
    return [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]


GEOHASH_COVER = {
    "id": "geohash-cover",
    "params": {"precisions": [5, 6], "geometry": "delta-int-1e5", "fields": ["CODE", "NAME"]},
}


def coverings():
    """Two blocks side by side, the first with a courtyard, each keyed by the
    cells its corners are in at precisions 5 and 6."""
    return coverings_declared(GEOHASH_COVER, None)


def coverings_in_attrs():
    """The same file, saying so in `attrs` as files did before PROFILES.md."""
    return coverings_declared(
        None, {"geohash-precisions": "5,6", "geometry": "delta-int-1e5", "payload-fields": "CODE,NAME"}
    )


def coverings_declared(profile, attrs, edit=lambda meta: meta):
    places = [
        ("A", "Marunouchi", [square(139.76, 35.68, 139.765, 35.685), square(139.762, 35.682, 139.763, 35.683)]),
        ("B", "Otemachi", [square(139.765, 35.68, 139.77, 35.685)]),
    ]
    builder = Builder(WriteOptions(terms_per_block=4, docs_per_payload_block=2))
    postings = {}
    for doc, (code, name, rings) in enumerate(places):
        builder.add_document(f"{code}\x1f{name}|{encode_rings(rings)}".encode())
        for lon, lat in rings[0]:
            for precision in (5, 6):
                postings.setdefault(geohash(lat, lon, precision), set()).add(doc)
    for cell in sorted(postings):
        for doc in sorted(postings[cell]):
            builder.add_posting(cell.encode(), doc)
    meta = Metadata(
        sources=[Provenance("sha2-256:" + "0" * 64, None, None, None)],
        profile=profile,
        attrs=attrs,
    ).encode()
    return MokujiIndex.open(BytesSource(builder.finish(edit(meta))))


class LookupPrefixTest(unittest.TestCase):
    def test_the_terms_a_prefix_begins_and_whether_each_is_the_one_asked(self):
        hits = lookup_prefix(dictionary(), "東京都千代田区丸の内1丁目1番", 10)
        self.assertEqual(
            [(h.term, h.doc, h.match) for h in hits],
            [(MARUNOUCHI, 1, "prefix"), ("東京都千代田区丸の内1丁目1番2号", 2, "prefix")],
        )
        self.assertEqual(hits[0].payload, "139.767201,35.681560")
        self.assertEqual([h.match for h in lookup_prefix(dictionary(), MARUNOUCHI, 10)], ["exact"])

    def test_an_address_typed_past_the_key_finds_the_term_it_begins_with(self):
        typed = MARUNOUCHI + "5階"
        self.assertEqual(lookup_prefix(dictionary(), typed, 10), [])
        hits = lookup_prefix(dictionary(), typed, 10, [typed])
        self.assertEqual(
            [(h.term, h.doc, h.match, h.payload) for h in hits],
            [(MARUNOUCHI, 1, "within", "139.767201,35.681560")],
        )
        self.assertEqual(lookup_prefix(dictionary(), "京都府", 10, ["京都府京都市"]), [])

    def test_the_limit_counts_documents(self):
        self.assertEqual(len(lookup_prefix(dictionary(), "東京都", 2)), 2)

    def test_a_limit_of_zero_reads_nothing(self):
        index = dictionary()
        index.reset_stats()
        self.assertEqual(lookup_prefix(index, "東京都", 0, ["東京都千代田区"]), [])
        self.assertEqual(index.stats.requests, 0)

    def test_the_longest_reading_is_the_longest_in_characters(self):
        # `𠀀𠀁` is two characters and four UTF-16 units; `丁目番` is three
        # of each. The longer in characters is the one the fallback takes.
        builder = Builder(WriteOptions())
        for term in ("丁目番", "𠀀𠀁"):
            builder.add_document(term.encode())
        builder.add_posting("丁目番".encode(), 0)
        builder.add_posting("𠀀𠀁".encode(), 1)
        meta = Metadata(sources=[Provenance("sha2-256:" + "0" * 64, None, None, None)]).encode()
        index = MokujiIndex.open(BytesSource(builder.finish(meta)))
        hits = lookup_prefix(index, "丁目番地Z", 10, ["𠀀𠀁Z", "丁目番Z"])
        self.assertEqual([(h.term, h.match) for h in hits], [("丁目番", "within")])


class CoveringsTest(unittest.TestCase):
    def test_geohash_agrees_with_the_published_example(self):
        self.assertEqual(geohash(57.64911, 10.40744, 11), "u4pruydqqvj")

    def test_cells_around_puts_the_point_first_then_wraps_and_stops_at_the_edges(self):
        self.assertEqual(
            cells_around(35.6812, 139.7671, 5),
            ["xn76u", "xn76e", "xn76s", "xn76t", "xn76g", "xn76v", "xn775", "xn77h", "xn77j"],
        )
        self.assertEqual(cells_around(35.6812, 139.7671, 5, nearest=True), ["xn76u", "xn76g", "xn77h", "xn775"])
        self.assertEqual(
            cells_around(0.0, 179.99, 3),
            ["xbp", "rzy", "rzz", "2pb", "xbn", "800", "xbq", "xbr", "802"],
        )
        self.assertEqual(cells_around(89.99, 0.0, 2), ["up", "gy", "un", "uq", "gz", "ur"])

    def test_decode_rings_closes_each_ring_and_contains_is_even_odd(self):
        rings = decode_rings("0,0,10,0,0,10,-10,0;3,3,4,0,0,4,-4,0", 1)
        self.assertEqual(rings[0], [(0, 0), (10, 0), (10, 10), (0, 10), (0, 0)])
        self.assertTrue(contains(rings, 1, 1))
        self.assertFalse(contains(rings, 5, 5))
        self.assertFalse(contains(rings, 11, 5))
        for hostile in ("0,x", "1_0,0", "١,0", "1.5,0", ",0"):
            with self.assertRaisesRegex(MokujiError, "rings are not integers", msg=hostile):
                decode_rings(hostile, 1)
        self.assertEqual(decode_rings(" +1 , -2 ", 1)[0][0], (1, -2))

    def test_decode_rings_refuses_a_ring_of_an_odd_number_of_values(self):
        # Half a vertex is not dropped: the ring would close on another polygon.
        for odd in ("0,0,10,0,0,10,5", "0,0,10,0,0,10;7"):
            with self.assertRaisesRegex(MokujiError, "half a vertex", msg=odd):
                decode_rings(odd, 1)
        # An empty ring holds no values, which is an even number of them.
        self.assertEqual(decode_rings("", 1), [[]])

    def test_locate_the_polygons_holding_a_point_named_by_the_files_fields(self):
        index = coverings()
        found = locate(index, 35.6801, 139.7601)
        self.assertEqual(found.cell, geohash(35.6801, 139.7601, 6))
        self.assertGreaterEqual(found.candidates, 1)
        self.assertEqual(
            [(p.doc, p.label, p.fields) for p in found.inside],
            [(0, "A\x1fMarunouchi", {"CODE": "A", "NAME": "Marunouchi"})],
        )
        self.assertEqual(len(found.inside[0].rings), 2)

        self.assertEqual([p.fields["CODE"] for p in locate(index, 35.6801, 139.7699).inside], ["B"])
        # In the courtyard: a candidate, but in neither.
        courtyard = locate(index, 35.6825, 139.7625)
        self.assertGreaterEqual(courtyard.candidates, 1)
        self.assertEqual(courtyard.inside, [])

    def test_locate_reads_a_file_that_says_so_in_attrs_as_one_with_the_profile(self):
        profiled = locate(coverings(), 35.6801, 139.7699)
        older = locate(coverings_in_attrs(), 35.6801, 139.7699)
        self.assertEqual([p.label for p in profiled.inside], [p.label for p in older.inside])
        self.assertEqual(profiled.candidates, older.candidates)
        self.assertEqual(fields_of(coverings()), ["CODE", "NAME"])
        self.assertEqual(precisions_of(coverings_in_attrs()), [5, 6])

    def test_a_profile_says_what_it_says_and_attrs_beside_another_are_not_read(self):
        attrs = {"geohash-precisions": "5,6", "geometry": "delta-int-1e5"}
        # Another profile: its file is not a covering, whatever its attrs say.
        other = coverings_declared({"id": "x-other", "params": {}}, attrs)
        self.assertEqual(other.profile.id, "x-other")
        self.assertIsNone(precisions_of(other))
        self.assertIsNone(scale_of(other))
        # And locate says which it follows.
        with self.assertRaisesRegex(MokujiError, "^the file follows the profile x-other, not geohash-cover$"):
            locate(other, 35.68, 139.76)
        # Precisions out of order, or out of range, are no precisions.
        for precisions in ([6, 5], [0], [13], [], [5, 5]):
            index = coverings_declared({"id": "geohash-cover", "params": {"precisions": precisions}}, None)
            self.assertIsNone(precisions_of(index), precisions)
        # Nor is a CBOR true, which Python counts as 1. The writer turns True
        # into 1, so the file's bytes are edited to hold one.
        written = b"\x6aprecisions\x81\x01"
        index = coverings_declared(
            {"id": "geohash-cover", "params": {"precisions": [1]}},
            None,
            lambda meta: meta.replace(written, b"\x6aprecisions\x81\xf5"),
        )
        self.assertEqual(index.profile.params["precisions"], [True])
        self.assertIsNone(precisions_of(index))
        # A geometry exponent past 12 is no geometry, in a profile or in attrs.
        self.assertIsNone(
            scale_of(coverings_declared({"id": "geohash-cover", "params": {"geometry": "delta-int-1e13"}}, None))
        )
        self.assertIsNone(scale_of(coverings_declared(None, {"geometry": "delta-int-1e13"})))
        self.assertEqual(scale_of(coverings_declared(None, {"geometry": "delta-int-1e12"})), 10**12)
        # Fields that are not all text, or none, are no fields.
        for fields in ([], ["CODE", 1], "CODE,NAME"):
            index = coverings_declared({"id": "geohash-cover", "params": {"fields": fields}}, None)
            self.assertIsNone(fields_of(index), fields)

    def test_locate_refuses_a_file_that_does_not_say_how_it_was_built(self):
        with self.assertRaisesRegex(MokujiError, "geohash precisions"):
            locate(dictionary(), 35.68, 139.76)
        # Unless the caller says.
        self.assertEqual(locate(dictionary(), 35.68, 139.76, precisions=[5], scale=1e5).inside, [])
        # Saying nothing is not saying.
        for scale in (0, -1, float("inf"), float("nan")):
            with self.assertRaisesRegex(MokujiError, "geohash precisions"):
                locate(dictionary(), 35.68, 139.76, precisions=[5], scale=scale)
        with self.assertRaisesRegex(MokujiError, "geohash precisions"):
            locate(dictionary(), 35.68, 139.76, precisions=[], scale=1e5)
        for precisions in ([0], [13], [5.0], [True]):
            with self.assertRaisesRegex(MokujiError, "geohash precisions"):
                locate(dictionary(), 35.68, 139.76, precisions=precisions, scale=1e5)

    def test_locate_falls_back_to_the_file_when_the_caller_says_nothing(self):
        index = coverings()
        self.assertEqual(
            locate(index, 35.6801, 139.7601, precisions=[], scale=float("nan")).inside,
            locate(index, 35.6801, 139.7601).inside,
        )


if __name__ == "__main__":
    unittest.main()
