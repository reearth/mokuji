#!/usr/bin/env python3
"""Build the `tiny` conformance fixture directly from SPEC.md.

This is deliberately an independent implementation. If the fixture were emitted
by the Rust writer, a mistake in the writer would simply be mirrored by the
reader that was developed against it, and the pair would agree with each other
rather than with the specification. Written twice, in two languages, from the
prose alone, a disagreement is visible.

It also serves as the first check that the specification is implementable by
someone holding nothing but the document.

Usage: python3 build_fixtures.py [--check]
"""

import argparse
import hashlib
import json
import math
import pathlib
import re
import struct
import sys
import unicodedata

HERE = pathlib.Path(__file__).parent

MAGIC = b"MOKUJI\x00\x00"
# The magic before it lost its version, which a 0.x reader still reads.
MAGIC_V0 = b"MOKUJIv0"
SPEC_MAJOR, SPEC_MINOR = 0, 1
HEADER_LEN = 64
SECTION_ENTRY_LEN = 24

FLAG_TERMDICT_MONOLITHIC = 1 << 0
FLAG_HAS_PAYLOAD = 1 << 1
FLAG_HAS_FREQS = 1 << 2
FLAG_HAS_POSITIONS = 1 << 3

SEC_META = 0x0001
SEC_DIGEST = 0x0002
DIGEST_SHA2_256 = 1
DIGEST_LEN = 33
SEC_TERM_INDEX = 0x0010
SEC_TERM_BLOCKS = 0x0011
SEC_TERM_BLOCK_OFFSETS = 0x0012
SEC_COMPLETIONS = 0x0013
SEC_POSTINGS = 0x0020
SEC_PAYLOAD = 0x0030
SEC_PAYLOAD_OFFSETS = 0x0031
SEC_DOC_LENGTHS = 0x0032
SEC_DOC_ATTRIBUTES = 0x0033
SEC_PAYLOAD_OFFSET_INDEX = 0x0034
SEC_PAYLOAD_OFFSET_CHUNKS = 0x0035
SEC_POSITIONS = 0x0060

# Small enough that every structure in the format appears more than once, which
# is what makes a fixture worth having: a single-block dictionary would never
# exercise the block search, and a single-document posting list would never
# exercise a gap.
TERMS_PER_BLOCK = 2
DOCS_PER_PAYLOAD_BLOCK = 2
# The most bytes a term's postings may take written in its dictionary entry
# (SPEC.md 5.3.4), the same bound the reference writer uses by default, so that
# both write the same bytes. A term is inlined only when that is also no longer
# than its run.
INLINE_POSTINGS = 8
INLINE = 1  # the postings_len that means "inline"

PAYLOAD_OPAQUE = 0
PAYLOAD_DELTA_INTS = 1

# The corpus. Deliberately shaped so that the dictionary has a shared prefix to
# front-code ("chiyoda" / "chuo"), a term in every document, and a term in one.
# A dictionary index rather than a document collection: one term names one
# record, the terms are already normalized, and the payload is a pair of
# coordinates rather than bytes. This is the shape an address index has, and
# the one the `tiny` fixture does not exercise.
# In term order, which for a dictionary is the order the documents have to be
# in: a term's postings are implied only when the document it names carries the
# term's own ID (SPEC.md 5.3.4).
DICT_DOCUMENTS = [
    ("大阪府大阪市中央区本町1丁目1番1号", "135.501000,34.682000"),
    ("東京都千代田区丸の内1丁目1番1号", "139.767201,35.681560"),
    ("東京都千代田区丸の内1丁目1番2号", "139.767258,35.681604"),
    ("東京都千代田区丸の内2丁目1番1号", "139.763447,35.680022"),
    ("東京都港区赤坂1丁目1番1号", "139.740331,35.667012"),
]

# Places under all their names, separated by U+001F for `name-list`. Numbered
# most important first, so that the completions this script writes — the
# smallest document IDs of a prefix — are the ones worth showing. `東京` and
# `東北` share their first character, so its bytes are prefixes too, including
# the two that stop inside it.
NAME_DOCUMENTS = [
    ("Black Sea\x1fČerné moře", "Black Sea"),
    ("Black Forest\x1fSchwarzwald", "Black Forest"),
    ("Blackpool", "Blackpool"),
    ("Bled", "Bled"),
    ("Tokyo\x1f東京", "Tokyo"),
    ("Tohoku\x1f東北", "Tohoku"),
]

# A segment added to `names` later (MANIFEST.md): a new place, and a new one
# with a name in another script.
NAME_DELTA_DOCUMENTS = [
    ("Black Mountain", "Black Mountain"),
    ("Tokyo Tower\x1f東京タワー", "Tokyo Tower"),
]

# `names`, then `names-delta`, with Black Sea — the first document every `b`
# entry of `names` lists — deleted. The delta's places are all in Japan, and
# the manifest says so; `names` states no region, so it is asked whatever the
# place (MANIFEST.md 7).
# --- geohash coverings (PROFILES.md, geohash-cover) -------------------------
#
# Polygons found by a point. Written here from PROFILES.md rather than from any
# library's geohash, so that a library that computes cells differently fails.

GEOHASH = "0123456789bcdefghjkmnpqrstuvwxyz"


def geohash_bounds(cell):
    """(west, south, east, north) of a cell: bits alternate from longitude."""
    lon, lat = [-180.0, 180.0], [-90.0, 90.0]
    even = True
    for ch in cell:
        bits = GEOHASH.index(ch)
        for shift in range(4, -1, -1):
            half = lon if even else lat
            mid = (half[0] + half[1]) / 2
            if bits >> shift & 1:
                half[0] = mid
            else:
                half[1] = mid
            even = not even
    return lon[0], lat[0], lon[1], lat[1]


def geohash_of(lat, lon, precision):
    lons, lats = [-180.0, 180.0], [-90.0, 90.0]
    out, bits, n, even = "", 0, 0, True
    while len(out) < precision:
        half, v = (lons, lon) if even else (lats, lat)
        mid = (half[0] + half[1]) / 2
        bits = bits * 2 + (v >= mid)
        if v >= mid:
            half[0] = mid
        else:
            half[1] = mid
        even = not even
        n += 1
        if n == 5:
            out += GEOHASH[bits]
            bits, n = 0, 0
    return out


COVER_SCALE = 10**6


def inside_of(cell, margin):
    """A rectangle `margin` of the cell's size inside it, in integers of
    1/COVER_SCALE degree, rounded inward: the cell alone covers it."""
    w, s, e, n = geohash_bounds(cell)
    dx, dy = (e - w) * margin, (n - s) * margin
    return (
        math.ceil((w + dx) * COVER_SCALE),
        math.ceil((s + dy) * COVER_SCALE),
        math.floor((e - dx) * COVER_SCALE),
        math.floor((n - dy) * COVER_SCALE),
    )


def ring_text(box):
    """A rectangle as PROFILES.md writes a ring: the first vertex, then each
    vertex's difference from the one before, the closing vertex left out."""
    w, s, e, n = box
    vertices = [(w, s), (e, s), (e, n), (w, n)]
    out, previous = [], (0, 0)
    for x, y in vertices:
        out += [x - previous[0], y - previous[1]]
        previous = (x, y)
    return ",".join(str(v) for v in out)


def even_odd(rings, x, y):
    inside = False
    for ring in rings:
        closed = ring + ring[:1]
        for (x1, y1), (x2, y2) in zip(closed, closed[1:]):
            if (y1 > y) != (y2 > y) and x < x1 + (y - y1) * (x2 - x1) / (y2 - y1):
                inside = not inside
    return inside


def parse_rings(text):
    rings = []
    for part in text.split(";"):
        values = [int(v) for v in part.split(",")]
        ring, x, y = [], 0, 0
        for dx, dy in zip(values[0::2], values[1::2]):
            x, y = x + dx, y + dy
            ring.append((x / COVER_SCALE, y / COVER_SCALE))
        rings.append(ring)
    return rings


# Two cells at precision 6 side by side near Tokyo Station, and a cell at 7
# inside the first. A polygon strictly inside a cell is covered by that cell
# alone, which keeps the dictionary to three cells.
COVER_WEST = geohash_of(35.6812, 139.7671, 6)
_w, _s, _e, _n = geohash_bounds(COVER_WEST)
COVER_EAST = geohash_of((_s + _n) / 2, _e + (_e - _w) / 2, 6)
COVER_INNER = geohash_of((_s + _n) / 2 + (_n - _s) / 16, (_w + _e) / 2 + (_e - _w) / 32, 7)
_east = inside_of(COVER_EAST, 0.1)
_cx, _cy = (_east[0] + _east[2]) // 2, (_east[1] + _east[3]) // 2
_hole = (_cx - 2000, _cy - 1000, _cx + 2000, _cy + 1000)

# Text (a covering's cells, and a name the file also holds), and payload: the
# label's fields joined by U+001F, then `|` and the rings.
COVER_DOCUMENTS = [
    (f"outer {COVER_WEST}", "A\x1fOuter|" + ring_text(inside_of(COVER_WEST, 0.1))),
    (f"inner {COVER_INNER}", "B\x1fInner|" + ring_text(inside_of(COVER_INNER, 0.1))),
    (f"courtyard {COVER_EAST}", "C\x1fCourtyard|" + ring_text(_east) + ";" + ring_text(_hole)),
    # A label alone, with no rings: a candidate, and never an answer.
    (f"label {COVER_EAST}", "D"),
]

COVER_PROFILE = {
    "profile": {
        "id": "geohash-cover",
        "params": {
            "precisions": [6, 7],
            "geometry": "delta-int-1e6",
            "fields": ["CODE", "NAME"],
        },
    }
}
# The same, as files said it before PROFILES.md.
COVER_ATTRS = {
    "attrs": {
        "geohash-precisions": "6,7",
        "geometry": "delta-int-1e6",
        "payload-fields": "CODE,NAME",
    }
}
class Raw(bytes):
    """A CBOR item written as these bytes, which `cbor` would not write:
    what a reader is to read though no writer here writes it."""


# What `tiny-lenient`'s metadata holds beside what a writer writes: values no
# writer here writes, under keys a reader does not use, which it reads all the
# same (SPEC.md 6). attrs is {"note": null, "ratio": 0.5, "public": true},
# the float as a double; `x-later`, a key no version defines, is an array of
# every other type and of forms that are well-formed but not canonical.
LENIENT_META = {
    "attrs": Raw(
        b"\xa3"
        + b"\x64note\xf6"
        + b"\x65ratio\xfb" + struct.pack(">d", 0.5)
        + b"\x66public\xf5"
    ),
    "x-later": Raw(
        b"\x8a"
        + b"\x20"  # -1
        + b"\x42\x00\xff"  # two bytes
        + b"\xc1\x00"  # tag 1 on 0
        + b"\xf9\x3e\x00"  # 1.5 as a half
        + b"\xf8\x20"  # simple value 32
        + b"\xf7"  # undefined
        + b"\x18\x01"  # 1 in a head wider than it needs
        + b"\xa2\x61b\x01\x61a\x02"  # {"b": 1, "a": 2}, out of order
        + b"\x61\xff"  # text that is not UTF-8
        + b"\xfa" + struct.pack(">f", 100000.0)  # a float as a single
    ),
}

# lat, lon, the finest cell, how many candidates, the labels of the polygons
# holding the point in document order, and the reads after opening.
LOCATE_CASES = [
    # In both A and B: found by the cell at 6 and the cell at 7, which are
    # in one dictionary block, and both in one payload block.
    (35.6815, 139.7633, "xn76urs", 2, ["A\x1fOuter", "B\x1fInner"], 2),
    # In A only: its cell at 7 names nothing, and B is not a candidate.
    (35.68, 139.76, "xn76ur6", 1, ["A\x1fOuter"], 2),
    # In C's ring.
    (35.6825, 139.77, "xn76uxc", 2, ["C\x1fCourtyard"], 2),
    # In C's hole: C and the label alone are candidates, and hold nothing.
    (35.6808, 139.7735, "xn76ux7", 2, [], 2),
    # Where no cell is.
    (35.6, 139.6, "xn7688v", 0, [], 1),
]


def locate(data, lat, lon):
    """PROFILES.md's question, asked of a file, reporting what it cost."""
    f = CountingFile(data)
    header, _, resident = load_resident(f)
    flags = int.from_bytes(header[10:12], "little")
    has_freqs = bool(flags & FLAG_HAS_FREQS)
    has_positions = bool(flags & FLAG_HAS_POSITIONS)
    num_docs = int.from_bytes(header[16:24], "little")
    meta = decode_cbor(resident[SEC_META])
    tokenizer = meta.get("tokenizer")
    assert isinstance(tokenizer, dict) and isinstance(tokenizer.get("id"), str) and tokenizer["id"], (
        "a tokenizer with no id"
    )
    if "profile" in meta:
        params = meta["profile"]["params"]
        precisions, geometry, fields = params["precisions"], params["geometry"], params.get("fields")
    else:
        attrs = meta["attrs"]
        precisions = [int(p) for p in attrs["geohash-precisions"].split(",")]
        geometry, fields = attrs["geometry"], attrs.get("payload-fields", "").split(",")
    assert geometry == "delta-int-1e6" and fields == ["CODE", "NAME"]
    f.reads = 0

    cell = geohash_of(lat, lon, max(precisions))
    # One read for each dictionary block the cells fall in, however many of
    # them are in it.
    blocks = {}
    docs = set()
    for p in precisions:
        term = cell[:p].encode()
        ordinal = find_block(resident[SEC_TERM_INDEX], term)
        if ordinal is None:
            continue
        if ordinal not in blocks:
            offsets = resident[SEC_TERM_BLOCK_OFFSETS]
            start = int.from_bytes(offsets[ordinal * 8 : ordinal * 8 + 8], "little")
            end = int.from_bytes(offsets[ordinal * 8 + 8 : ordinal * 8 + 16], "little")
            blocks[ordinal] = list(term_entries(f.read(start, end - start), has_positions, has_freqs, num_docs))
        for key, _id, _freq, offset, length, _places, stated in blocks[ordinal]:
            if key == term:
                listed = stated if stated is not None else decode_postings(f.read(offset, length), has_freqs)
                docs |= set(listed)
    cache = {}
    inside = []
    for doc in sorted(docs):
        payload = payload_of(f, resident, doc, cache)
        label, _, geometry = payload.partition("|")
        if geometry and even_odd(parse_rings(geometry), lon, lat):
            inside.append(label)
    return cell, len(docs), inside, f.reads


COLLECTION = [("names", [0], None), ("names-delta", [], ["JP"])]
# Files bound to a segment, listed with it (MANIFEST.md 3.4): segment, path
# without its extension, kind.
COMPANIONS = [("names", "names-companion", "ids")]

# prefix, limit, expected (segment, document, payload) triples, reads, and
# optionally the countries the query is about
COLLECTION_CASES = [
    # The `bl` entry lists Black Sea and Black Forest. With Black Sea deleted it
    # is short, and lists no more than that, so `names` reads its dictionary.
    ("bl", 2, [(0, 1, "Black Forest"), (0, 2, "Blackpool")], 5),
    # `names` has two live `black` places and the delta a third, after them.
    ("black", 10, [(0, 1, "Black Forest"), (0, 2, "Blackpool"), (1, 0, "Black Mountain")], 7),
    # The base fills the limit, so the delta is never asked.
    ("t", 2, [(0, 4, "Tokyo"), (0, 5, "Tohoku")], 1),
    # Nothing in `names`: one block proves it. In the delta, the prefix sorts
    # before the boundary key `東京タワー`, so the block before it is read on
    # faith (SPEC.md 4.1), then that one, then its run and the payload.
    ("東京タ", 10, [(1, 1, "Tokyo Tower")], 5),
    # About France, so the delta is not opened: its region is Japan. `names`
    # is, and proves the prefix absent with one block.
    ("東京タ", 10, [], 1, ["FR"]),
    # About Japan: both, and the same answer as with no place given.
    ("東京タ", 10, [(1, 1, "Tokyo Tower")], 5, ["JP", "KR"]),
]

DOCUMENTS = [
    ("tokyo chiyoda", "35.694,139.754"),
    ("tokyo chuo", "35.671,139.772"),
    ("tokyo shibuya", "35.664,139.698"),
    ("osaka chuo", "34.681,135.513"),
]


# --- primitives ------------------------------------------------------------


def varint(value):
    assert value >= 0
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        out.append(byte | 0x80 if value else byte)
        if not value:
            return bytes(out)


def read_varint(buf, pos):
    value = shift = 0
    while True:
        byte = buf[pos]
        pos += 1
        value |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return value, pos
        shift += 7


def front_coded(key, previous):
    shared = 0
    limit = min(len(key), len(previous))
    while shared < limit and key[shared] == previous[shared]:
        shared += 1
    suffix = key[shared:]
    return varint(shared) + varint(len(suffix)) + suffix


def read_front_coded(buf, pos, previous):
    shared, pos = read_varint(buf, pos)
    length, pos = read_varint(buf, pos)
    assert shared <= len(previous), "shared_len exceeds the preceding key"
    return previous[:shared] + buf[pos : pos + length], pos + length


def pack_group(values):
    """One bit-packed group: minimal width, least significant bit first."""
    width = max((v.bit_length() for v in values), default=0)
    acc = 0
    for i, v in enumerate(values):
        assert v.bit_length() <= width
        acc |= v << (i * width)
    nbytes = (len(values) * width + 7) // 8
    return bytes([width]) + acc.to_bytes(nbytes, "little")


def unpack_group(buf, pos, count):
    width = buf[pos]
    pos += 1
    nbytes = (count * width + 7) // 8
    assert width <= 64, "a bit width over 64"
    assert pos + nbytes <= len(buf), "a bit-packed group cut short"
    acc = int.from_bytes(buf[pos : pos + nbytes], "little")
    mask = (1 << width) - 1
    # Padding and a width wider than the values need are the writer's rules,
    # which a reader leaves alone (SPEC.md 5.4.1).
    values = [(acc >> (i * width)) & mask for i in range(count)]
    return values, pos + nbytes


def pack_values(values):
    return b"".join(pack_group(values[i : i + 128]) for i in range(0, len(values), 128))


def unpack_values(buf, pos, count):
    out = []
    while len(out) < count:
        group, pos = unpack_group(buf, pos, min(128, count - len(out)))
        out.extend(group)
    return out, pos


# --- canonical CBOR (RFC 8949 section 4.2) ---------------------------------


def cbor_head(major, value):
    if value < 24:
        return bytes([major << 5 | value])
    for extra, size in ((24, 1), (25, 2), (26, 4), (27, 8)):
        if value < 1 << (size * 8):
            return bytes([major << 5 | extra]) + value.to_bytes(size, "big")
    raise ValueError(value)


def cbor(value):
    if isinstance(value, Raw):
        return bytes(value)
    if isinstance(value, bool):
        raise TypeError("no booleans in this fixture")
    if isinstance(value, int):
        return cbor_head(0, value)
    if isinstance(value, str):
        raw = value.encode()
        return cbor_head(3, len(raw)) + raw
    if isinstance(value, list):
        return cbor_head(4, len(value)) + b"".join(cbor(v) for v in value)
    if isinstance(value, dict):
        # Deterministic encoding orders keys by their encoded bytes.
        items = sorted(((cbor(k), cbor(v)) for k, v in value.items()))
        return cbor_head(5, len(items)) + b"".join(k + v for k, v in items)
    raise TypeError(type(value))


def decode_cbor(buf, pos=0, top=True):
    """Any well-formed item, canonical or not, as SPEC.md 6 asks a reader to
    read one: what `cbor` writes, and what a `Raw` holds. A tag is read as
    the value it tags; undefined and unassigned simple values as None."""
    major, info = buf[pos] >> 5, buf[pos] & 31
    pos += 1
    if major == 7:
        if info in (20, 21):
            out = info == 21
        elif info < 24:
            out = None
        elif info == 24:
            assert buf[pos] >= 32, "a simple value in a form it may not take"
            out, pos = None, pos + 1
        else:
            fmt, size = {25: (">e", 2), 26: (">f", 4), 27: (">d", 8)}[info]
            out, pos = struct.unpack_from(fmt, buf, pos)[0], pos + size
    elif info < 24:
        value = info
    else:
        size = {24: 1, 25: 2, 26: 4, 27: 8}[info]
        value = int.from_bytes(buf[pos : pos + size], "big")
        pos += size
    if major == 7:
        pass  # read above
    elif major == 0:
        out = value
    elif major == 1:
        out = -1 - value
    elif major == 2:
        out, pos = bytes(buf[pos : pos + value]), pos + value
    elif major == 3:
        out, pos = buf[pos : pos + value].decode("utf-8", "replace"), pos + value
    elif major == 4:
        out = []
        for _ in range(value):
            item, pos = decode_cbor(buf, pos, False)
            out.append(item)
    elif major == 5:
        out = {}
        for _ in range(value):
            key, pos = decode_cbor(buf, pos, False)
            out[key], pos = decode_cbor(buf, pos, False)
    else:
        out, pos = decode_cbor(buf, pos, False)  # a tag
    if top:
        assert pos == len(buf), "trailing bytes after the metadata"
        return out
    return out, pos


# --- index construction ----------------------------------------------------


# Unicode White_Space, spelled out. Python's str.isspace() is not it: it also
# counts U+001C to U+001F, which would make the name-list separator a space.
WHITE_SPACE = re.compile(
    "[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a"
    "\u2028\u2029\u202f\u205f\u3000]+"
)


def name(text):
    """One name as TOKENIZERS.md's `name-list` normalizes it."""
    lowered = unicodedata.normalize("NFKC", text).lower()
    return " ".join(w for w in WHITE_SPACE.split(lowered) if w)


def tokenize(text, tokenizer_id):
    """The fixture's tokenizers. Recorded, not specified."""
    if tokenizer_id == "identity":
        return [text]
    if tokenizer_id == "name-list":
        return [n for n in map(name, text.split("\x1f")) if n]
    assert tokenizer_id == "space-split", tokenizer_id
    return text.split(" ")


def build_index(documents, tokenizer_id):
    """Term to document to the positions it occupies there."""
    postings = {}
    for doc_id, (text, _) in enumerate(documents):
        for at, token in enumerate(tokenize(text, tokenizer_id)):
            postings.setdefault(token, {}).setdefault(doc_id, []).append(at)
    # Byte order, which is what the dictionary is sorted by; for text outside
    # ASCII it is not the order Python sorts strings in.
    return {term: postings[term] for term in sorted(postings, key=str.encode)}


def zigzag(v):
    return (v << 1) ^ (v >> 63) if v < 0 else v << 1


def scale(text, decimals):
    """A decimal number as an integer of 10^-decimals units, rounded half up."""
    negative = text.startswith("-")
    whole, _, fraction = text.lstrip("+-").partition(".")
    value = int(whole or 0)
    for i in range(decimals):
        value = value * 10 + (int(fraction[i]) if i < len(fraction) else 0)
    if len(fraction) > decimals and fraction[decimals] >= "5":
        value += 1
    return -value if negative else value


def encode_positions(docs):
    """One run per term: each document's positions, gaps after the first."""
    out = bytearray()
    for doc_id in sorted(docs):
        places = docs[doc_id]
        values = [places[0]] + [places[i] - places[i - 1] - 1 for i in range(1, len(places))]
        out += pack_values(values)
    return bytes(out)


def encode_postings(docs, term_id):
    doc_ids = sorted(docs)
    # The dictionary can state this by itself: one document, whose ID is this
    # term's own, at frequency one (SPEC.md section 5.3.4). Writing it out would
    # record nothing and cost a range read to read back.
    if doc_ids == [term_id] and len(docs[term_id]) == 1:
        return b""

    values = [doc_ids[0]] + [
        doc_ids[i] - doc_ids[i - 1] - 1 for i in range(1, len(doc_ids))
    ]
    freqs = [len(docs[d]) - 1 for d in doc_ids]
    return bytes([0]) + varint(len(doc_ids)) + pack_values(values) + pack_values(freqs)


def inline_postings(index, terms, runs, bound):
    """Moves short postings into their entries (SPEC.md 5.3.4).

    Per block, since each entry's first document is predicted from the last
    document an earlier implied or inline entry in the same block named.
    Returns the inline bytes by term, and empties the runs of the terms moved.
    """
    inline = {}
    for start in range(0, len(terms), TERMS_PER_BLOCK):
        expected = start
        for term_id in range(start, min(start + TERMS_PER_BLOCK, len(terms))):
            term = terms[term_id]
            if not runs[term]:  # implied: the document is the term's own ID
                expected = term_id + 1
                continue
            docs = sorted(index[term])
            out = bytearray(varint(zigzag(docs[0] - expected)))
            for a, b in zip(docs, docs[1:]):
                out += varint(b - a - 1)
            for d in docs:
                out += varint(len(index[term][d]) - 1)
            if len(out) <= bound and len(out) <= len(runs[term]):
                inline[term] = bytes(out)
                runs[term] = b""
                expected = docs[-1] + 1
    return inline


def encode_term_block(entries, first_term_id, postings_offsets, positions_offsets=None):
    out = bytearray(varint(len(entries)) + varint(first_term_id))
    previous_key = b""
    previous_offset = None
    previous_positions = None
    for i, ((term, doc_freq, length, inline), offset) in enumerate(zip(entries, postings_offsets)):
        out += front_coded(term.encode(), previous_key)
        out += varint(doc_freq)
        out += varint(offset if previous_offset is None else offset - previous_offset)
        if inline is not None:
            out += varint(INLINE) + inline
        else:
            out += varint(length)
        if positions_offsets is not None:
            at, plen = positions_offsets[i]
            out += varint(at if previous_positions is None else at - previous_positions)
            out += varint(plen)
            previous_positions = at
        previous_key = term.encode()
        previous_offset = offset
    return bytes(out)


def encode_payload_block(values, decimals=None):
    """One payload block, opaque or as delta-coded integers (SPEC.md 5.5)."""
    out = bytearray(varint(len(values)))
    if decimals is None:
        for value in values:
            raw = value.encode()
            out += varint(len(raw)) + raw
        return bytes(out)

    previous = None
    for value in values:
        row = [scale(field, decimals) for field in value.split(",")]
        for i, v in enumerate(row):
            # Deltas never cross a block boundary: a block is addressed on its
            # own and must decode on its own.
            out += varint(zigzag(v if previous is None else v - previous[i]))
        previous = row
    return bytes(out)


def encode_completions(index, runs, min_terms, max_span, docs_per_entry):
    """The completions section (SPEC.md 5.3.5), by brute force.

    Every non-empty byte prefix of every term is tried against the definition,
    rather than walked the way a writer might to avoid trying them: the point
    of this script is to follow the prose, not to be quick.
    """
    keys = {term.encode(): term for term in index}
    prefixes = {key[:n] for key in keys for n in range(1, len(key) + 1)}
    entries = []
    for prefix in sorted(prefixes):
        matched = [term for key, term in keys.items() if key.startswith(prefix)]
        span = sum(len(runs[term]) for term in matched)
        if not ((min_terms and len(matched) >= min_terms) or (max_span and span >= max_span)):
            continue
        # This script's choice of documents: the smallest IDs, which are the
        # most important because the fixture was numbered that way.
        docs = sorted({doc for term in matched for doc in index[term]})[:docs_per_entry]
        entries.append((prefix, docs))

    out = bytearray(varint(min_terms) + varint(max_span) + varint(docs_per_entry))
    out += varint(len(entries))
    previous = b""
    for prefix, docs in entries:
        out += front_coded(prefix, previous)
        previous = prefix
        out += varint(len(docs))
        last = 0
        for doc in docs:
            out += varint(zigzag(doc - last))
            last = doc
    return bytes(out)


def chunk(items, size):
    return [items[i : i + size] for i in range(0, len(items), size)]


def build(documents=None, decimals=None, corpus_name="tiny.corpus.txt",
          tokenizer_id="space-split", doc_lengths=False, columns=None,
          positions=False, extra=None, completions=None, license=None,
          inline=INLINE_POSTINGS, binds=(), docs_per_block=DOCS_PER_PAYLOAD_BLOCK,
          offset_chunk=None, meta=None, table_slack=0):
    documents = DOCUMENTS if documents is None else documents
    index = build_index(documents, tokenizer_id)
    terms = list(index)
    runs = {term: encode_postings(index[term], i) for i, term in enumerate(terms)}
    bound = inline
    inline = inline_postings(index, terms, runs, bound)
    places = {term: encode_positions(index[term]) for term in terms} if positions else None
    term_chunks = chunk(terms, TERMS_PER_BLOCK)

    payload_blocks = [
        encode_payload_block([p for _, p in group], decimals)
        for group in chunk(documents, docs_per_block)
    ]
    # Payload offsets in chunks of `offset_chunk` blocks rather than resident
    # (SPEC.md 5.5.1a): an index of the chunks where the offsets would be, and
    # the chunks after the payload, each its first block's offset and then
    # every block's length. Only the offset depends on where the payload is,
    # and it is always 8 bytes, so the chunks' size is known now.
    offset_chunks = (
        None if offset_chunk is None else chunk(payload_blocks, offset_chunk)
    )
    def chunk_record(first, group):
        return first.to_bytes(8, "little") + b"".join(varint(len(b)) for b in group)
    values_per_doc = 0 if decimals is None else len(documents[0][1].split(","))

    # The length in tokens of each document, which is what a scorer needs and
    # the header cannot give (SPEC.md 5.7).
    lengths = None
    if doc_lengths:
        lengths = pack_values([len(tokenize(t, tokenizer_id)) for t, _ in documents])

    # Named columns of per-document numbers (SPEC.md 5.8): payload that can be
    # read in bulk and read early.
    attributes = None
    if columns:
        out = bytearray(varint(len(columns)))
        for name, exponent, _ in columns:
            raw = name.encode()
            out += varint(len(raw)) + raw + bytes([exponent & 0xFF])
        for _, _, values in columns:
            out += pack_values([zigzag(v) for v in values])
        attributes = bytes(out)

    term_index = bytearray(len(term_chunks).to_bytes(4, "little"))
    previous = b""
    for group in term_chunks:
        term_index += front_coded(group[0].encode(), previous)
        previous = group[0].encode()
    term_index = bytes(term_index)

    completed = encode_completions(index, runs, *completions) if completions else None

    corpus = (HERE / corpus_name).read_bytes()
    meta = cbor(
        {
            "generation": 1,
            "source": [
                {
                    "content_hash": "sha2-256:" + hashlib.sha256(corpus).hexdigest(),
                    "uri": f"conformance/fixtures/{corpus_name}",
                }
            ]
            # A Mokuji file this one names the documents of, and so is bound
            # to (SPEC.md 6.1): its digest and length, beside its hash.
            + [
                {
                    "content_hash": "sha2-256:" + hashlib.sha256(bound).hexdigest(),
                    "uri": f"conformance/fixtures/{bound_name}.mokuji",
                    "digest": digest_of(bound),
                    "length": len(bound),
                }
                for bound_name, bound in binds
            ],
            "generator": {
                "name": "build_fixtures.py",
                "version": "0.1",
                "params": {
                    "terms_per_block": TERMS_PER_BLOCK,
                    "docs_per_payload_block": docs_per_block,
                    "payload": "opaque" if decimals is None else f"ints:{decimals}",
                    "doc_lengths": 1 if doc_lengths else 0,
                    "positions": 1 if positions else 0,
                    "inline_postings": bound,
                    **(
                        {"completions": "{},{},{} by document order".format(*completions)}
                        if completions
                        else {}
                    ),
                    **(
                        {"attributes": [f"{n}:{-e}" for n, e, _ in columns]}
                        if columns
                        else {}
                    ),
                },
            },
            "tokenizer": {"id": tokenizer_id, "params": {}},
            # The index's license and the credit its results carry (SPEC.md 6).
            **({"license": license[0], "attribution": license[1]} if license else {}),
            # A profile (SPEC.md 6, PROFILES.md), or attrs, as a fixture says.
            **(meta or {}),
        }
    )

    # Postings are placed before the term blocks that point into them, so a
    # postings offset is known before any term block is built. With the
    # opposite order each depends on the size of the other, which has no fixed
    # point once blocks are compressed.
    order = [SEC_META, SEC_DIGEST, SEC_TERM_INDEX]
    # Resident, and depends on no offset, so it sits with the term index.
    if completed is not None:
        order.append(SEC_COMPLETIONS)
    order += [
        SEC_TERM_BLOCK_OFFSETS,
        SEC_PAYLOAD_OFFSETS if offset_chunks is None else SEC_PAYLOAD_OFFSET_INDEX,
    ]
    if lengths is not None:
        order.append(SEC_DOC_LENGTHS)
    if attributes is not None:
        order.append(SEC_DOC_ATTRIBUTES)
    order.append(SEC_POSTINGS)
    if places is not None:
        order.append(SEC_POSITIONS)
    order += [SEC_TERM_BLOCKS, SEC_PAYLOAD]
    if offset_chunks is not None:
        # After the payload, whose offsets they hold.
        order.append(SEC_PAYLOAD_OFFSET_CHUNKS)
    # Sections this version does not define, placed last so that everything a
    # reader looks for is where it would be without them. A conformant reader
    # ignores both (SPEC.md 5.2); they are here so that "ignores" is tested
    # rather than assumed.
    extra = dict(extra or {})
    order += sorted(extra)
    # `table_slack` bytes after the table's entries, which its stated length
    # covers and a reader ignores (SPEC.md 5.2).
    head = HEADER_LEN + SECTION_ENTRY_LEN * len(order) + table_slack
    payload_offsets_len = (
        12 + 8 * (len(payload_blocks) + 1)
        if offset_chunks is None
        else 16 + 8 * (len(offset_chunks) + 1)
    )
    postings_at = (
        head
        + len(meta)
        + DIGEST_LEN
        + len(term_index)
        + (len(completed) if completed is not None else 0)
        + 8 * (len(term_chunks) + 1)
        + payload_offsets_len
        + (len(lengths) if lengths is not None else 0)
        + (len(attributes) if attributes is not None else 0)
    )

    offsets, cursor = {}, postings_at
    for term in terms:
        offsets[term] = cursor
        cursor += len(runs[term])

    positions_at = cursor
    place_offsets = {}
    if places is not None:
        cursor = positions_at
        for term in terms:
            place_offsets[term] = (cursor, len(places[term]))
            cursor += len(places[term])

    blocks, term_id = [], 0
    for group in term_chunks:
        entries = [(t, len(index[t]), len(runs[t]), inline.get(t)) for t in group]
        blocks.append(
            encode_term_block(
                entries,
                term_id,
                [offsets[t] for t in group],
                [place_offsets[t] for t in group] if places is not None else None,
            )
        )
        term_id += len(group)

    sizes = {
        SEC_META: len(meta),
        SEC_DIGEST: DIGEST_LEN,
        **({SEC_DOC_LENGTHS: len(lengths)} if lengths is not None else {}),
        **({SEC_DOC_ATTRIBUTES: len(attributes)} if attributes is not None else {}),
        SEC_TERM_INDEX: len(term_index),
        **({SEC_COMPLETIONS: len(completed)} if completed is not None else {}),
        SEC_TERM_BLOCK_OFFSETS: 8 * (len(term_chunks) + 1),
        **(
            {SEC_PAYLOAD_OFFSETS: payload_offsets_len}
            if offset_chunks is None
            else {
                SEC_PAYLOAD_OFFSET_INDEX: payload_offsets_len,
                SEC_PAYLOAD_OFFSET_CHUNKS: sum(
                    len(chunk_record(0, group)) for group in offset_chunks
                ),
            }
        ),
        SEC_POSTINGS: sum(len(runs[t]) for t in terms),
        **({SEC_POSITIONS: sum(len(places[t]) for t in terms)} if places is not None else {}),
        SEC_TERM_BLOCKS: sum(len(b) for b in blocks),
        SEC_PAYLOAD: sum(len(b) for b in payload_blocks),
        **{sid: len(body) for sid, body in extra.items()},
    }
    placed, cursor = {}, head
    for sid in order:
        placed[sid] = cursor
        cursor += sizes[sid]
    assert placed[SEC_POSTINGS] == postings_at

    term_block_offsets = b"".join(
        (placed[SEC_TERM_BLOCKS] + o).to_bytes(8, "little")
        for o in running_offsets(blocks)
    )
    payload_offsets = (
        bytes(
            [
                PAYLOAD_OPAQUE if decimals is None else PAYLOAD_DELTA_INTS,
                values_per_doc,
                (-decimals) & 0xFF if decimals is not None else 0,
                0,  # reserved
            ]
        )
        + docs_per_block.to_bytes(4, "little")
        + len(payload_blocks).to_bytes(4, "little")
    )
    if offset_chunks is None:
        payload_offsets += b"".join(
            (placed[SEC_PAYLOAD] + o).to_bytes(8, "little")
            for o in running_offsets(payload_blocks)
        )
    else:
        starts = running_offsets(payload_blocks)
        records = [
            chunk_record(placed[SEC_PAYLOAD] + starts[i * offset_chunk], group)
            for i, group in enumerate(offset_chunks)
        ]
        payload_offsets += offset_chunk.to_bytes(4, "little") + b"".join(
            (placed[SEC_PAYLOAD_OFFSET_CHUNKS] + o).to_bytes(8, "little")
            for o in running_offsets(records)
        )

    bodies = {
        SEC_META: meta,
        **({SEC_DOC_LENGTHS: lengths} if lengths is not None else {}),
        **({SEC_DOC_ATTRIBUTES: attributes} if attributes is not None else {}),
        SEC_TERM_INDEX: term_index,
        **({SEC_COMPLETIONS: completed} if completed is not None else {}),
        SEC_TERM_BLOCK_OFFSETS: term_block_offsets,
        **(
            {SEC_PAYLOAD_OFFSETS: payload_offsets}
            if offset_chunks is None
            else {
                SEC_PAYLOAD_OFFSET_INDEX: payload_offsets,
                SEC_PAYLOAD_OFFSET_CHUNKS: b"".join(records),
            }
        ),
        SEC_TERM_BLOCKS: b"".join(blocks),
        SEC_POSTINGS: b"".join(runs[t] for t in terms),
        **({SEC_POSITIONS: b"".join(places[t] for t in terms)} if places is not None else {}),
        SEC_PAYLOAD: b"".join(payload_blocks),
        **extra,
    }
    # Filled in once the header is, since it covers part of it.
    bodies[SEC_DIGEST] = bytes(DIGEST_LEN)

    for sid, body in bodies.items():
        assert len(body) == sizes[sid], sid

    header = bytearray(HEADER_LEN)
    header[0:8] = MAGIC
    header[8] = SPEC_MAJOR
    header[9] = SPEC_MINOR
    flags = FLAG_HAS_PAYLOAD | FLAG_HAS_FREQS
    if places is not None:
        flags |= FLAG_HAS_POSITIONS
    header[10:12] = flags.to_bytes(2, "little")
    header[12:16] = len(order).to_bytes(4, "little")
    header[16:24] = len(documents).to_bytes(8, "little")
    header[24:32] = sum(len(tokenize(t, tokenizer_id)) for t, _ in documents).to_bytes(
        8, "little"
    )
    header[32:40] = HEADER_LEN.to_bytes(8, "little")
    header[40:44] = (SECTION_ENTRY_LEN * len(order) + table_slack).to_bytes(4, "little")

    # The header from the version to the statistics, then every other section
    # as the table states it, in the table's order, and its bytes (SPEC.md
    # 5.9). Nothing here depends on where a section is.
    digest = hashlib.sha256(bytes(header[8:32]))
    for sid in sorted(bodies):
        if sid == SEC_DIGEST:
            continue
        digest.update(sid.to_bytes(2, "little") + bytes([0]) + len(bodies[sid]).to_bytes(8, "little"))
        digest.update(bodies[sid])
    bodies[SEC_DIGEST] = bytes([DIGEST_SHA2_256]) + digest.digest()

    table = bytearray()
    regions = [(0, HEADER_LEN, "header")]
    for sid in sorted(bodies):
        entry = bytearray(SECTION_ENTRY_LEN)
        entry[0:2] = sid.to_bytes(2, "little")
        entry[2] = 0  # raw
        entry[8:16] = placed[sid].to_bytes(8, "little")
        entry[16:24] = sizes[sid].to_bytes(8, "little")
        table += entry
    table += bytes(table_slack)
    regions.append((HEADER_LEN, len(table), "section table"))

    out = bytearray(header + table)
    for sid in order:
        assert len(out) == placed[sid]
        regions.append((placed[sid], sizes[sid], section_name(sid)))
        out += bodies[sid]
    return bytes(out), regions


def running_offsets(blocks):
    offsets, cursor = [], 0
    for block in blocks:
        offsets.append(cursor)
        cursor += len(block)
    offsets.append(cursor)
    return offsets


def section_name(sid):
    return {
        SEC_META: "meta",
        SEC_DIGEST: "digest",
        SEC_TERM_INDEX: "term index",
        SEC_TERM_BLOCKS: "term blocks",
        SEC_TERM_BLOCK_OFFSETS: "term block offsets",
        SEC_COMPLETIONS: "completions",
        SEC_POSTINGS: "postings",
        SEC_POSITIONS: "positions",
        SEC_PAYLOAD: "payload",
        SEC_PAYLOAD_OFFSETS: "payload offsets",
        SEC_DOC_LENGTHS: "document lengths",
        SEC_DOC_ATTRIBUTES: "document attributes",
        SEC_PAYLOAD_OFFSET_INDEX: "payload offset chunk index",
        SEC_PAYLOAD_OFFSET_CHUNKS: "payload offset chunks",
    }.get(sid, f"unrecognized section {sid:#06x}")


# --- reading back ----------------------------------------------------------


class CountingFile:
    """Reads ranges and counts them, the way a conformance reader does."""

    def __init__(self, data):
        self.data = data
        self.reads = 0

    def read(self, offset, length):
        assert offset + length <= len(self.data), "range outside the file"
        self.reads += 1
        return self.data[offset : offset + length]


def load_resident(f):
    header = f.read(0, HEADER_LEN)
    assert header[0:8] in (MAGIC, MAGIC_V0)
    assert header[8] == SPEC_MAJOR
    count = int.from_bytes(header[12:16], "little")
    table_offset = int.from_bytes(header[32:40], "little")
    table_len = int.from_bytes(header[40:44], "little")
    # Checked before anything is sized from the count (SPEC.md 8). A longer
    # table is allowed, and what is past its entries ignored (SPEC.md 5.2).
    assert table_len >= count * SECTION_ENTRY_LEN, "section table shorter than its count"
    table = f.read(table_offset, table_len)

    sections, previous_id = {}, None
    for i in range(count):
        entry = table[i * SECTION_ENTRY_LEN : (i + 1) * SECTION_ENTRY_LEN]
        sid = int.from_bytes(entry[0:2], "little")
        # Raw by rule, not by what this script reads (SPEC.md 5.2).
        assert sid not in (SEC_POSTINGS, SEC_POSITIONS) or entry[2] == 0, "postings or positions not raw"
        # The codec of a section it does not read is ignored with the section.
        assert entry[2] == 0 or sid not in SECTIONS_READ, "this script reads raw sections only"
        assert previous_id is None or sid > previous_id, "table is not sorted"
        previous_id = sid
        sections[sid] = (
            int.from_bytes(entry[8:16], "little"),
            int.from_bytes(entry[16:24], "little"),
        )

    resident = {sid: f.read(*sections[sid]) for sid in sorted(sections) if sid in
                (SEC_META, SEC_DIGEST, SEC_TERM_INDEX, SEC_COMPLETIONS,
                 SEC_TERM_BLOCK_OFFSETS, SEC_PAYLOAD_OFFSETS, SEC_PAYLOAD_OFFSET_INDEX)}
    flags = int.from_bytes(header[10:12], "little")
    for sid in (SEC_META, SEC_TERM_INDEX, SEC_TERM_BLOCKS, SEC_TERM_BLOCK_OFFSETS, SEC_POSTINGS):
        assert sid in sections, "a required section is missing"
    assert not flags & FLAG_HAS_POSITIONS or SEC_POSITIONS in sections, "no positions section"
    term_blocks_at, term_blocks_len = sections[SEC_TERM_BLOCKS]
    block_count = int.from_bytes(resident[SEC_TERM_INDEX][0:4], "little")
    offsets = resident[SEC_TERM_BLOCK_OFFSETS]
    assert len(offsets) == 8 * (block_count + 1), "term block offsets of the wrong length"
    increasing(offsets, 0, block_count + 1, "term block offsets")
    assert term_blocks_at <= u(offsets, 0, 8), "a term block outside its section"
    assert u(offsets, block_count * 8, 8) <= term_blocks_at + term_blocks_len, "a term block outside its section"
    if SEC_PAYLOAD_OFFSETS in resident:
        held = resident[SEC_PAYLOAD_OFFSETS]
        assert len(held) >= 12, "payload offsets too short"
        assert u(held, 4, 4) > 0, "docs_per_block is zero"
        payload_blocks = u(held, 8, 4)
        assert len(held) == 12 + 8 * (payload_blocks + 1), "payload offsets of the wrong length"
        increasing(held, 12, payload_blocks + 1, "payload offsets")
    if SEC_DOC_LENGTHS in sections:
        held = f.read(*sections[SEC_DOC_LENGTHS])
        _, end = unpack_values(held, 0, int.from_bytes(header[16:24], "little"))
        assert end == len(held), "document lengths do not fill their section"
    resident["placed"] = {
        sid: sections[sid] for sid in (SEC_POSTINGS, SEC_PAYLOAD, SEC_PAYLOAD_OFFSET_CHUNKS)
        if sid in sections
    }
    if flags & FLAG_HAS_PAYLOAD:
        chunked = SEC_PAYLOAD_OFFSET_INDEX in sections
        assert not (chunked and SEC_PAYLOAD_OFFSETS in sections), "both forms of payload offsets"
        assert chunked or SEC_PAYLOAD_OFFSETS in sections, "no payload offsets"
        assert not chunked or SEC_PAYLOAD_OFFSET_CHUNKS in sections, "a chunk index without chunks"
    if SEC_DIGEST in resident:
        held = resident[SEC_DIGEST]
        assert held, "the digest section is empty"
        assert held[0] != DIGEST_SHA2_256 or len(held) == DIGEST_LEN, "a SHA-256 digest is not 33 bytes"
    meta = decode_cbor(resident[SEC_META])
    tokenizer = meta.get("tokenizer")
    assert isinstance(tokenizer, dict) and isinstance(tokenizer.get("id"), str) and tokenizer["id"], (
        "a tokenizer with no id"
    )
    if "profile" in meta:
        # Which profiles there are is the registry's; the shape is SPEC.md 6's.
        profile = meta["profile"]
        assert isinstance(profile, dict) and isinstance(profile.get("id"), str), "a profile with no id"
        assert isinstance(profile.get("params"), dict), "a profile with no params map"
    return header, sections, resident


# The sections this script decodes; any other is skipped, codec and all.
SECTIONS_READ = (
    SEC_META, SEC_DIGEST, SEC_TERM_INDEX, SEC_COMPLETIONS, SEC_TERM_BLOCKS,
    SEC_TERM_BLOCK_OFFSETS, SEC_POSTINGS, SEC_PAYLOAD, SEC_PAYLOAD_OFFSETS,
    SEC_DOC_LENGTHS, SEC_PAYLOAD_OFFSET_INDEX, SEC_PAYLOAD_OFFSET_CHUNKS, SEC_POSITIONS,
)


def increasing(section, at, count, what):
    """`count` u64 offsets from `at`, each greater than the one before: two
    equal would be an empty block (SPEC.md 5.3.3, 5.5.1)."""
    values = [u(section, at + i * 8, 8) for i in range(count)]
    assert all(a < b for a, b in zip(values, values[1:])), f"{what} not strictly increasing"


def digest_of(data):
    """A file's digest (SPEC.md 5.9) as metadata writes it, or None."""
    _, _, resident = load_resident(CountingFile(data))
    return resident_digest(resident)


def resident_digest(resident):
    section = resident.get(SEC_DIGEST)
    if section is None or section[0] != DIGEST_SHA2_256:
        return None
    return "sha2-256:" + section[1:].hex()


def bound(data, source):
    """Whether `data` may be read with `source` (SPEC.md 6.1), and the reads
    it took after both were open."""
    f, g = CountingFile(data), CountingFile(source)
    _, _, resident = load_resident(f)
    _, _, held = load_resident(g)
    f.reads = g.reads = 0
    # From what opening both held, and nothing read since.
    digest = resident_digest(held)
    meta = decode_cbor(resident[SEC_META])
    ok = digest is not None and any(
        entry.get("digest") == digest and entry.get("length") == len(source)
        for entry in meta["source"]
    )
    return ok, f.reads + g.reads


def find_block(term_index, term):
    """The greatest boundary key not exceeding `term`; None if it precedes all."""
    count = int.from_bytes(term_index[0:4], "little")
    pos, previous, found = 4, b"", None
    for ordinal in range(count):
        key, pos = read_front_coded(term_index, pos, previous)
        assert key > previous or ordinal == 0, "boundary keys are not increasing"
        if key <= term:
            found = ordinal
        previous = key
    return found


def term_entries(block, has_positions, has_freqs, num_docs):
    """Every entry of a term block, in order.

    Yields (key, term_id, doc_freq, offset, length, places, stated): `length`
    is the bytes of the postings section the term occupies, and `stated` the
    postings the entry gives itself, implied or inline, or None for a run.
    """
    count, pos = read_varint(block, 0)
    first_term_id, pos = read_varint(block, pos)
    key, offset = b"", None
    positions_at = None
    expected = first_term_id
    for i in range(count):
        term_id = first_term_id + i
        previous = key
        key, pos = read_front_coded(block, pos, key)
        assert i == 0 or key > previous, "terms within a block do not increase"
        doc_freq, pos = read_varint(block, pos)
        delta, pos = read_varint(block, pos)
        offset = delta if offset is None else offset + delta
        length, pos = read_varint(block, pos)
        stated = None
        if length == 0:
            assert doc_freq == 1, "implied postings must have a doc_freq of 1"
            assert term_id < num_docs, "implied postings name a document outside the index"
            stated = {term_id: 1}
            expected = term_id + 1
        elif length == INLINE:
            # The first document predicted from the entry before, the rest as
            # gaps less one, then frequencies less one (SPEC.md 5.3.4).
            assert doc_freq > 0, "inline postings must name a document"
            raw, pos = read_varint(block, pos)
            docs = [expected + unzigzag(raw)]
            for _ in range(doc_freq - 1):
                gap, pos = read_varint(block, pos)
                docs.append(docs[-1] + gap + 1)
            assert 0 <= docs[0] and docs[-1] < num_docs, "inline postings outside the index"
            freqs = [1] * doc_freq
            if has_freqs:
                for j in range(doc_freq):
                    raw, pos = read_varint(block, pos)
                    freqs[j] = raw + 1
            stated = dict(zip(docs, freqs))
            expected = docs[-1] + 1
        places = None
        if has_positions:
            # Two more varints an entry carries only when the file has
            # positions, which is why the flag has to be read first.
            pdelta, pos = read_varint(block, pos)
            positions_at = pdelta if positions_at is None else positions_at + pdelta
            plen, pos = read_varint(block, pos)
            places = (positions_at, plen)
        stored = 0 if stated is not None else length
        yield key, term_id, doc_freq, offset, stored, places, stated
    assert pos == len(block), "trailing bytes in term block"


def lookup(f, resident, ordinal, term, has_positions, has_freqs, num_docs):
    offsets = resident[SEC_TERM_BLOCK_OFFSETS]
    start = int.from_bytes(offsets[ordinal * 8 : ordinal * 8 + 8], "little")
    end = int.from_bytes(offsets[ordinal * 8 + 8 : ordinal * 8 + 16], "little")
    block = f.read(start, end - start)
    for key, term_id, doc_freq, offset, length, places, stated in term_entries(
        block, has_positions, has_freqs, num_docs
    ):
        if key == term:
            return term_id, doc_freq, offset, length, places, stated
    return None


def decode_postings(run, has_freqs):
    assert run[0] == 0, "unexpected postings codec"
    count, pos = read_varint(run, 1)
    values, pos = unpack_values(run, pos, count)
    doc_ids, current = [], None
    for v in values:
        current = v if current is None else current + v + 1
        doc_ids.append(current)
    freqs = [1] * count
    if has_freqs:
        raw, pos = unpack_values(run, pos, count)
        freqs = [v + 1 for v in raw]
    assert pos == len(run), "trailing bytes in postings run"
    return dict(zip(doc_ids, freqs))


def unzigzag(v):
    return (v >> 1) ^ -(v & 1)


def render(values, exponent):
    """value * 10^exponent, keeping the zeros the file's scale claims."""
    out = []
    for v in values:
        if exponent == 0:
            out.append(str(v))
            continue
        unit = 10 ** -exponent
        sign = "-" if v < 0 else ""
        v = abs(v)
        out.append(f"{sign}{v // unit}.{v % unit:0{-exponent}d}")
    return ",".join(out)


def payload_offsets(resident):
    return resident.get(SEC_PAYLOAD_OFFSETS) or resident[SEC_PAYLOAD_OFFSET_INDEX]


def payload_bounds(f, resident, ordinal, cache):
    """Where payload block `ordinal` is: from the resident offsets, or from
    its chunk, read the first time and then held (SPEC.md 5.5.1a)."""
    section = payload_offsets(resident)
    if SEC_PAYLOAD_OFFSET_INDEX not in resident:
        base = 12 + ordinal * 8
        return (
            int.from_bytes(section[base : base + 8], "little"),
            int.from_bytes(section[base + 8 : base + 16], "little"),
        )
    block_count = int.from_bytes(section[8:12], "little")
    per_chunk = int.from_bytes(section[12:16], "little")
    assert per_chunk > 0, "payload offset chunks hold no blocks"
    chunks = -(-block_count // per_chunk)
    assert len(section) == 16 + 8 * (chunks + 1), "chunk index length"
    assert ordinal < block_count, "document has no payload block"
    c, i = divmod(ordinal, per_chunk)
    key = ("chunk", c)
    if key not in cache:
        start = int.from_bytes(section[16 + c * 8 : 24 + c * 8], "little")
        end = int.from_bytes(section[24 + c * 8 : 32 + c * 8], "little")
        where, length = resident["placed"][SEC_PAYLOAD_OFFSET_CHUNKS]
        first = int.from_bytes(section[16:24], "little")
        last = int.from_bytes(section[16 + chunks * 8 : 24 + chunks * 8], "little")
        assert (first, last) == (where, where + length), "chunks do not fill their section"
        assert where <= start < end <= where + length, "chunk outside its section"
        record = f.read(start, end - start)
        payload_at, payload_len = resident["placed"][SEC_PAYLOAD]
        cursor = int.from_bytes(record[0:8], "little")
        assert cursor >= payload_at, "payload block outside the payload section"
        starts, pos = [cursor], 8
        for _ in range(min(per_chunk, block_count - c * per_chunk)):
            length, pos = read_varint(record, pos)
            assert length > 0, "empty payload block"
            cursor += length
            assert cursor <= payload_at + payload_len, "payload block outside the payload section"
            starts.append(cursor)
        assert pos == len(record), "trailing bytes in a payload offset chunk"
        # The blocks are the payload section in order, across chunks as within
        # them: checked against the section's ends, and against a neighbour
        # whenever it is held.
        assert c != 0 or starts[0] == payload_at, "chunks do not begin with the payload"
        assert c != chunks - 1 or starts[-1] == payload_at + payload_len, "chunks do not end with the payload"
        before, after = cache.get(("chunk", c - 1)), cache.get(("chunk", c + 1))
        assert before is None or before[-1] == starts[0], "chunks are not contiguous"
        assert after is None or after[0] == starts[-1], "chunks are not contiguous"
        cache[key] = starts
    return cache[key][i], cache[key][i + 1]


def payload_of(f, resident, doc_id, cache):
    section = payload_offsets(resident)
    codec = section[0]
    assert codec in (PAYLOAD_OPAQUE, PAYLOAD_DELTA_INTS), "unknown payload codec"
    values_per_doc = section[1]
    exponent = section[2] - 256 if section[2] > 127 else section[2]
    per_block = int.from_bytes(section[4:8], "little")
    ordinal, index = divmod(doc_id, per_block)
    # Results are visited in document ID order and payload is stored in that
    # order, so documents sharing a block share a read. This is the difference
    # between m and m' in SPEC section 4.
    if ordinal not in cache:
        start, end = payload_bounds(f, resident, ordinal, cache)
        cache[ordinal] = f.read(start, end - start)
    block = cache[ordinal]

    count, pos = read_varint(block, 0)
    assert index < count
    if codec == 0:
        for i in range(count):
            length, pos = read_varint(block, pos)
            if i == index:
                return block[pos : pos + length].decode()
            pos += length
        raise AssertionError("unreachable")

    # Every entry up to the wanted one, because each is a difference from the
    # one before it.
    values = [0] * values_per_doc
    for entry in range(index + 1):
        for i in range(values_per_doc):
            raw, pos = read_varint(block, pos)
            delta = unzigzag(raw)
            values[i] = delta if entry == 0 else values[i] + delta
    return render(values, exponent)


def search(data, query):
    """An intersection query, reporting what it cost."""
    f = CountingFile(data)
    header, _, resident = load_resident(f)
    flags = int.from_bytes(header[10:12], "little")
    has_freqs = bool(flags & FLAG_HAS_FREQS)
    has_positions = bool(flags & FLAG_HAS_POSITIONS)
    f.reads = 0  # the resident set is accounted for separately

    results = None
    for term in query:
        ordinal = find_block(resident[SEC_TERM_INDEX], term.encode())
        if ordinal is None:
            return {}, f.reads
        num_docs = int.from_bytes(header[16:24], "little")
        entry = lookup(f, resident, ordinal, term.encode(), has_positions, has_freqs, num_docs)
        if entry is None:
            return {}, f.reads
        term_id, doc_freq, offset, length, _places, stated = entry
        if stated is None:
            at, size = resident["placed"][SEC_POSTINGS]
            assert at <= offset and offset + length <= at + size, "a postings run outside its section"
        docs = stated if stated is not None else decode_postings(f.read(offset, length), has_freqs)
        assert len(docs) == doc_freq, "doc_freq disagrees with the postings run"
        results = docs.keys() if results is None else results & docs.keys()

    cache = {}
    return {d: payload_of(f, resident, d, cache) for d in sorted(results)}, f.reads


def payload_span(data, docs):
    """Payload for documents named by ID, with no term (SPEC.md 4): no
    dictionary or postings read, and one read per distinct block."""
    f = CountingFile(data)
    _, _, resident = load_resident(f)
    f.reads = 0
    cache = {}
    got = [payload_of(f, resident, d, cache) for d in docs]
    section = payload_offsets(resident)
    per_block = int.from_bytes(section[4:8], "little")
    blocks = {d // per_block for d in docs}
    # Plus, with chunked offsets, a read for each chunk those blocks are in
    # (SPEC.md 4).
    chunks = (
        len({b // int.from_bytes(section[12:16], "little") for b in blocks})
        if SEC_PAYLOAD_OFFSET_INDEX in resident
        else 0
    )
    assert f.reads <= len(blocks) + chunks
    return got, f.reads


def read_completions(section, num_docs):
    """Entries by prefix, checking what SPEC.md 5.3.5 requires of a reader."""
    min_terms, pos = read_varint(section, 0)
    max_span, pos = read_varint(section, pos)
    docs_per_entry, pos = read_varint(section, pos)
    count, pos = read_varint(section, pos)
    assert docs_per_entry > 0
    entries, prefix = {}, b""
    for _ in range(count):
        key, pos = read_front_coded(section, pos, prefix)
        assert key and key > prefix, "completion prefixes are not strictly increasing"
        prefix = key
        n, pos = read_varint(section, pos)
        assert 0 < n <= docs_per_entry
        docs, last = [], 0
        for _ in range(n):
            raw, pos = read_varint(section, pos)
            last += unzigzag(raw)
            assert 0 <= last < num_docs and last not in docs
            docs.append(last)
        entries[key] = docs
    assert pos == len(section), "trailing bytes in the completions section"
    return docs_per_entry, entries


def complete(data, prefix, limit, payload=True):
    """The first `limit` documents of a prefix, and whether an entry answered.

    From the completions section when the prefix has an entry that reaches the
    limit — or lists fewer than it may, which means it lists them all — at no
    read before the payload. Otherwise every term the prefix matches, walked
    as SPEC.md 4.1 describes: the first block on faith, later ones only while
    their boundary key still shares the prefix, and one read for the postings
    of the whole run of terms.
    """
    f = CountingFile(data)
    header, _, resident = load_resident(f)
    num_docs = int.from_bytes(header[16:24], "little")
    has_freqs = bool(int.from_bytes(header[10:12], "little") & FLAG_HAS_FREQS)
    f.reads = 0
    prefix = prefix.encode()

    docs = None
    if SEC_COMPLETIONS in resident:
        docs_per_entry, entries = read_completions(resident[SEC_COMPLETIONS], num_docs)
        listed = entries.get(prefix)
        if listed is not None and (limit <= len(listed) or len(listed) < docs_per_entry):
            docs = listed[:limit]
    from_table = docs is not None

    if docs is None:
        term_index = resident[SEC_TERM_INDEX]
        count = int.from_bytes(term_index[0:4], "little")
        boundaries, pos, key = [], 4, b""
        for _ in range(count):
            key, pos = read_front_coded(term_index, pos, key)
            boundaries.append(key)
        start = find_block(term_index, prefix) or 0
        offsets = resident[SEC_TERM_BLOCK_OFFSETS]
        matched, term_id = [], None
        for ordinal in range(start, count):
            if ordinal > start and not boundaries[ordinal].startswith(prefix):
                break
            lo = int.from_bytes(offsets[ordinal * 8 : ordinal * 8 + 8], "little")
            hi = int.from_bytes(offsets[ordinal * 8 + 8 : ordinal * 8 + 16], "little")
            block = f.read(lo, hi - lo)
            for key, term_id, doc_freq, offset, length, _, stated in term_entries(
                block, False, has_freqs, num_docs
            ):
                if key.startswith(prefix):
                    matched.append((term_id, doc_freq, offset, length, stated))
        stored = [m for m in matched if m[3]]
        span = b""
        if stored:
            lo = stored[0][2]
            span = f.read(lo, stored[-1][2] + stored[-1][3] - lo)
        found = set()
        for term_id, doc_freq, offset, length, stated in matched:
            if stated is None:
                run = span[offset - stored[0][2] : offset - stored[0][2] + length]
                stated = decode_postings(run, has_freqs)
            found |= stated.keys()
        docs = sorted(found)[:limit]

    if not payload:
        return docs, f.reads, from_table
    cache = {}
    return [(d, payload_of(f, resident, d, cache)) for d in docs], f.reads, from_table


def listed_per_entry(data):
    """How many documents a segment's completion entries list, or 0 for none."""
    f = CountingFile(data)
    header, _, resident = load_resident(f)
    if SEC_COMPLETIONS not in resident:
        return 0
    num_docs = int.from_bytes(header[16:24], "little")
    return read_completions(resident[SEC_COMPLETIONS], num_docs)[0]


def collection_complete(segments, prefix, limit):
    """The first `limit` live documents of a prefix across a collection.

    MANIFEST.md 3.2: segments in manifest order, stopping once there are
    enough. In each, the entry first; then, if deletes took some, all the entry
    lists; then as many again as the segment has deletes, which is enough
    however they fall. `segments` is (file bytes, deletes) in manifest order.
    Returns (segment, document, payload) triples in collection order, and the
    reads, payload included.
    """
    hits, reads = [], 0
    for at, (data, deletes) in enumerate(segments):
        need = limit - len(hits)
        if need == 0:
            break
        live = []
        for ask in (need, max(listed_per_entry(data), need), need + len(deletes)):
            docs, spent, _ = complete(data, prefix, ask, payload=False)
            reads += spent
            live = [d for d in docs if d not in deletes]
            if len(live) >= need or len(docs) < ask:
                break
        hits += [(at, d) for d in live[:need]]

    out = []
    for at, (data, _) in enumerate(segments):
        f = CountingFile(data)
        _, _, resident = load_resident(f)
        f.reads = 0
        cache = {}
        mine = sorted(d for s, d in hits if s == at)
        payloads = {d: payload_of(f, resident, d, cache) for d in mine}
        reads += f.reads
        out += [(s, d, payloads[d]) for s, d in hits if s == at]
    order = {(s, d): i for i, (s, d) in enumerate(hits)}
    out.sort(key=lambda t: order[(t[0], t[1])])
    return out, reads


# --- output ----------------------------------------------------------------


def hexdump(data, regions):
    lines = []
    for offset, length, label in regions:
        lines.append(f"\n{label} ({length} bytes at {offset})")
        for base in range(offset, offset + length, 16):
            row = data[base : min(base + 16, offset + length)]
            hexpart = " ".join(f"{b:02x}" for b in row)
            text = "".join(chr(b) if 32 <= b < 127 else "." for b in row)
            lines.append(f"  {base:08x}  {hexpart:<47}  |{text}|")
    return "\n".join(lines).lstrip() + "\n"


FIXTURES = [
    {
        "name": "tiny",
        "documents": DOCUMENTS,
        "decimals": None,
        "tokenizer_id": "space-split",
        "doc_lengths": True,
        "positions": True,
        # query, expected result, expected reads
        "cases": [
            (["tokyo"], {0: "35.694,139.754", 1: "35.671,139.772", 2: "35.664,139.698"}, 4),
            # `chuo`'s two documents are inline in its entry (SPEC.md 5.3.4);
            # `tokyo`'s run is shorter than inline would be, so it stays a
            # run.
            (["tokyo", "chuo"], {1: "35.671,139.772"}, 4),
            # `chiyoda` names document 0 and is term 0, so its postings are
            # implied and cost no read: the term block and the payload, nothing
            # else.
            (["chiyoda"], {0: "35.694,139.754"}, 2),
            (["osaka", "tokyo"], {}, 3),
            # `osaka` is term 2 and names document 3, so it cannot be implied,
            # but its postings are inline: the term block and the payload.
            (["osaka"], {3: "34.681,135.513"}, 2),
            # An absent term still costs the block read that proves it absent.
            (["kyoto"], {}, 1),
        ],
        # docs by ID, expected payloads in that order, reads (SPEC.md 4)
        "payload_cases": [
            # In the order asked, one read for each of the two blocks.
            ([3, 0], ["34.681,135.513", "35.694,139.754"], 2),
            # A document asked twice, and its neighbour, are in one block.
            ([1, 0, 1], ["35.671,139.772", "35.694,139.754", "35.671,139.772"], 1),
            ([], [], 0),
        ],
    },
    {
        # `tiny`, plus two sections this version does not define: one in the
        # range reserved for the specification and one in the application range.
        # A reader has to answer identically and read exactly as often, which is
        # what forward compatibility means in practice.
        "name": "tiny-extra",
        "documents": DOCUMENTS,
        "decimals": None,
        "tokenizer_id": "space-split",
        "doc_lengths": True,
        "positions": True,
        "extra": {
            0x0099: b"a section a later version of this specification might define",
            0x8000: b"a section an application defined, which is nobody else's business",
        },
        "cases": [
            (["tokyo"], {0: "35.694,139.754", 1: "35.671,139.772", 2: "35.664,139.698"}, 4),
            (["chiyoda"], {0: "35.694,139.754"}, 2),
            (["kyoto"], {}, 1),
        ],
    },
    {
        # `tiny` with a document a payload block and its payload offsets in
        # chunks of three blocks (SPEC.md 5.5.1a): blocks 0 to 2 in the first
        # chunk, block 3 alone in the second. The same answers as `tiny`, and a
        # read more for each chunk a question reaches.
        "name": "tiny-chunked",
        "documents": DOCUMENTS,
        "decimals": None,
        "tokenizer_id": "space-split",
        "doc_lengths": True,
        "positions": True,
        "docs_per_block": 1,
        "offset_chunk": 3,
        "cases": [
            # The term block, the run, the first chunk, and three blocks.
            (["tokyo"], {0: "35.694,139.754", 1: "35.671,139.772", 2: "35.664,139.698"}, 6),
            (["chiyoda"], {0: "35.694,139.754"}, 3),
            # Block 3, in the second chunk, which holds only it.
            (["osaka"], {3: "34.681,135.513"}, 3),
            # No result, so no chunk.
            (["osaka", "tokyo"], {}, 3),
            (["kyoto"], {}, 1),
        ],
        "payload_cases": [
            # Each document in a chunk of its own: two chunks, two blocks.
            ([3, 0], ["34.681,135.513", "35.694,139.754"], 4),
            # One chunk, read once, and two blocks.
            ([1, 0, 1], ["35.671,139.772", "35.694,139.754", "35.671,139.772"], 3),
            ([], [], 0),
        ],
    },
    {
        "name": "dict",
        "documents": DICT_DOCUMENTS,
        "decimals": 6,
        "tokenizer_id": "identity",
        # A dictionary of places wants a ranking prior, and this is where one
        # goes: read for many records at once, before any payload is fetched.
        "columns": [("importance", 0, [40, 90, 85, 70, 60])],
        "cases": [
            (["東京都千代田区丸の内1丁目1番1号"], {1: "139.767201,35.681560"}, 2),
            (["大阪府大阪市中央区本町1丁目1番1号"], {0: "135.501000,34.682000"}, 2),
            (["東京都新宿区"], {}, 1),
        ],
        "payload_cases": [
            # Every entry up to the wanted one decoded, in three blocks.
            ([4, 1, 2], ["139.740331,35.667012", "139.767201,35.681560", "139.767258,35.681604"], 3),
        ],
    },
    {
        # Completion (SPEC.md 5.3.5): each name one term, and an entry for
        # every prefix that at least two terms begin with.
        "name": "names",
        "documents": NAME_DOCUMENTS,
        "decimals": None,
        "tokenizer_id": "name-list",
        "completions": (2, 0, 2),
        "license": ("CC0-1.0", "Mokuji conformance fixtures"),
        # Every postings run stored, so that a prefix whose terms have several
        # is read in one span (SPEC.md 4.1); `tiny` is where inline postings
        # are exercised.
        "inline_postings": 0,
        "cases": [
            (["tokyo"], {4: "Tokyo"}, 3),
            (["東京"], {4: "Tokyo"}, 3),
        ],
        # prefix, limit, expected (doc, payload) pairs, reads, from the table
        "completions_cases": [
            # Shared by four names, so an entry answers, and the two documents
            # it lists share a payload block: one read in all.
            ("bl", 2, [(0, "Black Sea"), (1, "Black Forest")], 1, True),
            # One more than the entry lists, so the dictionary: two term blocks,
            # one postings read for the two runs stored (`blackpool` and `bled`
            # name their own documents), and two payload blocks.
            ("bl", 3, [(0, "Black Sea"), (1, "Black Forest"), (2, "Blackpool")], 5, False),
            # A prefix of one name is cheap and has no entry.
            ("black s", 10, [(0, "Black Sea")], 3, False),
            # The first character of `東京` and `東北`.
            ("東", 2, [(4, "Tokyo"), (5, "Tohoku")], 1, True),
            # Proven absent by the one block it would be in.
            ("x", 10, [], 1, False),
        ],
    },
    {
        "name": "names-delta",
        "documents": NAME_DELTA_DOCUMENTS,
        "decimals": None,
        "tokenizer_id": "name-list",
        "completions": (2, 0, 2),
        "license": ("CC0-1.0", "Mokuji conformance fixtures"),
        # Written the way `names` is, since a segment is written the way its
        # collection's base is.
        "inline_postings": 0,
        "cases": [],
    },
    {
        # A file bound to `names` (SPEC.md 6.1): its payload holds document
        # IDs of `names`, which mean something only beside those bytes. The
        # collection lists it as a companion of `names` (MANIFEST.md 3.4).
        "name": "names-companion",
        "documents": [("sea", "0"), ("forest", "1")],
        "decimals": None,
        "tokenizer_id": "space-split",
        "binds": ["names"],
        "cases": [],
    },
    {
        # Polygons a point is located in (PROFILES.md, geohash-cover): cells
        # as terms, labels and rings as payload, and the profile saying how.
        "name": "cover",
        "documents": COVER_DOCUMENTS,
        "decimals": None,
        "tokenizer_id": "space-split",
        "meta": COVER_PROFILE,
        "locate": True,
        "cases": [],
    },
    {
        # `cover`, saying so in attrs as files did before the profile
        # registry: a reader answers the same.
        "name": "cover-attrs",
        "documents": COVER_DOCUMENTS,
        "decimals": None,
        "tokenizer_id": "space-split",
        "meta": COVER_ATTRS,
        "locate": True,
        "cases": [],
    },
]

# A file, a file read with it, whether the pair holds (SPEC.md 6.1), and the
# reads it took once both were open.
PAIR_CASES = [
    ("names-companion", "names", True, 0),
    # Another file, so another digest, though both are `name-list` gazetteers
    # written the same way.
    ("names-companion", "names-delta", False, 0),
    ("names-companion", "tiny", False, 0),
    # Bound to nothing, so no file is its source.
    ("tiny", "names", False, 0),
    # `names` with a byte after its last section: every section, and so the
    # digest, is the same, and only the length tells it from `names`.
    ("names-companion", "names-longer", False, 0),
]


def check(spec, data):
    if spec.get("locate"):
        for lat, lon, cell, candidates, inside, expected_reads in LOCATE_CASES:
            got = locate(data, lat, lon)
            assert got[:3] == (cell, candidates, inside), (spec["name"], lat, lon, got)
            # One read for each precision's dictionary block at most, one for
            # each run, and one for each payload block (SPEC.md 4).
            assert got[3] <= 2 * 2 + candidates, (spec["name"], lat, lon, got)
            assert got[3] == expected_reads, (spec["name"], lat, lon, got[3], expected_reads)
    for docs, expected, expected_reads in spec.get("payload_cases", []):
        got, reads = payload_span(data, docs)
        assert got == expected, (spec["name"], docs, got, expected)
        assert reads == expected_reads, (spec["name"], docs, reads, expected_reads)
    for prefix, limit, expected, expected_reads, expected_table in spec.get("completions_cases", []):
        got, reads, from_table = complete(data, prefix, limit)
        assert got == expected, (spec["name"], prefix, got, expected)
        assert from_table == expected_table, (spec["name"], prefix, from_table)
        assert reads == expected_reads, (spec["name"], prefix, reads, expected_reads)
    for query, expected, expected_reads in spec["cases"]:
        got, reads = search(data, query)
        assert got == expected, (spec["name"], query, got, expected)
        bound = 2 * len(query) + len(expected)
        if "offset_chunk" in spec:
            # A read for each chunk of offsets the results' blocks are in
            # (SPEC.md 4).
            per_block = spec.get("docs_per_block", DOCS_PER_PAYLOAD_BLOCK)
            bound += len({d // per_block // spec["offset_chunk"] for d in expected})
        assert reads <= bound, (spec["name"], query, reads, bound)
        assert reads == expected_reads, (spec["name"], query, reads, expected_reads)


# --- malformed files ---------------------------------------------------------
#
# Each is a well-formed fixture with one rule of SPEC.md broken, for the
# [[malformed]] cases: a reader has to reject it, cleanly, when it opens the
# file or when it runs the case's query (SPEC.md 8). They are made by editing
# bytes in place, so that everything but the one broken rule stays as it was.


def u(data, at, size):
    return int.from_bytes(data[at : at + size], "little")


def put(data, at, size, value):
    data[at : at + size] = value.to_bytes(size, "little")


def section_entries(data):
    """Section ID to (where its table entry is, offset, length)."""
    count, table = u(data, 12, 4), u(data, 32, 8)
    entries = {}
    for i in range(count):
        at = table + i * SECTION_ENTRY_LEN
        entries[u(data, at, 2)] = (at, u(data, at + 8, 8), u(data, at + 16, 8))
    return entries


def entry_fields(data, term):
    """Where the fields of `term`'s dictionary entry are, in the whole file."""
    flags = u(data, 10, 2)
    has_freqs, has_positions = flags & FLAG_HAS_FREQS, flags & FLAG_HAS_POSITIONS
    sections = section_entries(data)
    _, offsets_at, offsets_len = sections[SEC_TERM_BLOCK_OFFSETS]
    for ordinal in range(offsets_len // 8 - 1):
        start = u(data, offsets_at + ordinal * 8, 8)
        end = u(data, offsets_at + ordinal * 8 + 8, 8)
        block = data[start:end]
        count, pos = read_varint(block, 0)
        first_term_id_at = pos
        _, pos = read_varint(block, pos)
        key, offset = b"", None
        for _ in range(count):
            key, pos = read_front_coded(block, pos, key)
            doc_freq_at = pos
            doc_freq, pos = read_varint(block, pos)
            delta, pos = read_varint(block, pos)
            offset = delta if offset is None else offset + delta
            length_at = pos
            length, pos = read_varint(block, pos)
            fields = {
                "ordinal": ordinal,
                "first_term_id": start + first_term_id_at,
                "doc_freq": start + doc_freq_at,
                "postings_len": start + length_at,
                "postings": (offset, length),
            }
            if length == INLINE:
                fields["inline"] = start + pos
                for _ in range(doc_freq * (2 if has_freqs else 1)):
                    _, pos = read_varint(block, pos)
            if has_positions:
                _, pos = read_varint(block, pos)
                _, pos = read_varint(block, pos)
            if key == term.encode():
                return fields
    raise KeyError(term)


def set_byte(data, at, value):
    data[at] = value
    return data


def term_index_key(data, ordinal):
    """Where boundary key `ordinal`'s suffix begins."""
    _, at, _ = section_entries(data)[SEC_TERM_INDEX]
    pos, key = at + 4, b""
    for i in range(ordinal + 1):
        key, end = read_front_coded(data, pos, key)
        _, after = read_varint(data, pos)
        _, suffix_at = read_varint(data, after)
        pos = end
    return suffix_at


def completion_entry(data, prefix):
    """Where the fields of the completion entry for `prefix` are."""
    _, at, _ = section_entries(data)[SEC_COMPLETIONS]
    pos = at
    for _ in range(3):
        _, pos = read_varint(data, pos)
    count, pos = read_varint(data, pos)
    key = b""
    for _ in range(count):
        key_at = pos
        key, pos = read_front_coded(data, pos, key)
        n, docs_at = read_varint(data, pos)
        pos = docs_at
        values = []
        for _ in range(n):
            values.append(pos)
            _, pos = read_varint(data, pos)
        if key == (prefix if isinstance(prefix, bytes) else prefix.encode()):
            return {"key": key_at, "docs": values}
    raise KeyError(prefix)


def lenient_of(data):
    """A well-formed file with every field a reader ignores set, and two
    positions groups a writer would not have written, read the same."""
    d = bytearray(data)
    # Flag bit 0, once TERMDICT_MONOLITHIC, and bit 15 (SPEC.md 5.1.1).
    put(d, 10, 2, u(d, 10, 2) | 0x0001 | 0x8000)
    d[44:64] = bytes(range(1, 21))  # the header's reserved bytes
    sections = section_entries(d)
    for at, _, _ in sections.values():
        d[at + 3 : at + 8] = b"\xa5" * 5  # an entry's reserved bytes
    # Codecs no version defines, on the two sections a reader ignores.
    d[sections[0x0099][0] + 2] = 7
    d[sections[0x8000][0] + 2] = 9
    _, at, _ = sections[SEC_PAYLOAD_OFFSETS]
    d[at + 3] = 0x5A  # the payload offsets' reserved byte
    # `chuo`'s positions, after `chiyoda`'s two bytes: a group for each of its
    # documents, one position each. The first is written at width 2 where 1
    # does, the second with a padding bit set: the same positions either way.
    _, at, _ = sections[SEC_POSITIONS]
    assert d[at + 2 : at + 6] == b"\x01\x01\x01\x01"
    d[at + 2] = 2
    d[at + 5] = 0x81
    # The digest is left as it was: it covers the table's codecs and these
    # bytes, and no case here asks a reader to compare it.
    return bytes(d)


def malformed_bad_magic(d):
    return set_byte(d, 0, ord("X"))


def malformed_unknown_major(d):
    return set_byte(d, 8, SPEC_MAJOR + 1)


def malformed_table_past_end(d):
    # The section table's length is unchanged, so it now runs past the end.
    put(d, 32, 8, len(d) - SECTION_ENTRY_LEN)
    return d


def malformed_section_count_huge(d):
    # Four billion entries in a table of 24 bytes each: a reader that sizes a
    # list from the count before it checks it against the table allocates
    # around a hundred gigabytes.
    put(d, 12, 4, 0xFFFFFFFF)
    return d


def malformed_section_past_end(d):
    at, _, length = section_entries(d)[SEC_META]
    put(d, at + 16, 8, length + len(d))
    return d


def malformed_block_past_end(d):
    _, at, length = section_entries(d)[SEC_TERM_BLOCK_OFFSETS]
    put(d, at + length - 8, 8, len(d) + 64)
    return d


def malformed_block_count_huge(d):
    _, at, _ = section_entries(d)[SEC_TERM_INDEX]
    put(d, at, 4, 0xFFFFFFFF)
    return d


def malformed_term_index_out_of_order(d):
    # The second boundary key, `osaka`, shares nothing with `chiyoda` before
    # it; as `asaka` it sorts before it.
    at = term_index_key(d, 1)
    assert d[at : at + 5] == b"osaka"
    return set_byte(d, at, ord("a"))


def malformed_implied_doc_freq(d):
    at = entry_fields(d, "chiyoda")["doc_freq"]
    assert d[at] == 1 and d[entry_fields(d, "chiyoda")["postings_len"]] == 0
    return set_byte(d, at, 2)


def malformed_implied_past_index(d):
    # The last block's first term ID moved up by one: its one term, implied,
    # now names document 5 of 5.
    fields = entry_fields(d, "東京都港区赤坂1丁目1番1号")
    assert d[fields["first_term_id"]] == 4 and d[fields["postings_len"]] == 0
    return set_byte(d, fields["first_term_id"], 5)


def malformed_inline_doc_freq_zero(d):
    fields = entry_fields(d, "osaka")
    assert d[fields["postings_len"]] == INLINE and d[fields["doc_freq"]] == 1
    return set_byte(d, fields["doc_freq"], 0)


def malformed_inline_past_index(d):
    # `osaka` names document 3, written as zigzag(3 - 2) = 2; zigzag(5) = 10
    # names document 7 of 4.
    at = entry_fields(d, "osaka")["inline"]
    assert d[at] == 2
    return set_byte(d, at, 10)


def malformed_run_past_index(d):
    # `tokyo`'s run in `names` holds document 4 as one three-bit value; all
    # three bits set make it document 7 of 6.
    offset, length = entry_fields(d, "tokyo")["postings"]
    run = d[offset : offset + length]
    assert run[:4] == bytes([0, 1, 3, 0b100]), run
    return set_byte(d, offset + 3, 0b111)


def malformed_unit_length(d):
    # dict-deflate's term index is compressed as one unit; it declares one
    # byte more than it holds.
    # Adding one to the varint's low seven bits keeps it the same length.
    _, at, _ = section_entries(d)[SEC_TERM_INDEX]
    assert d[at] & 0x7F != 0x7F
    return set_byte(d, at, d[at] + 1)


def malformed_unit_length_huge(d):
    # The same unit declaring 2**62 bytes: allocating that before decompressing
    # anything is what SPEC.md 5.6 puts the length first to prevent.
    return regrown_term_index(d, varint(1 << 62))


def malformed_varint_overlong(d):
    # The same unit's length, its own value, in eleven bytes: ten that carry
    # nothing and a last that ends it.
    _, at, _ = section_entries(d)[SEC_TERM_INDEX]
    length, end = read_varint(d, at)
    head = bytearray(varint(length))
    head[-1] |= 0x80
    head += b"\x80" * (10 - len(head)) + b"\x00"
    assert len(head) == 11
    return regrown_term_index(d, bytes(head))


def malformed_unit_trailing_bytes(d):
    # The same unit with a byte after its deflate stream, which the declared
    # length still matches.
    return regrown_term_index(d, None, b"\x00")


def regrown_term_index(d, head=None, tail=b""):
    """dict-deflate with its term index unit's length rewritten as `head`, or
    `tail` after the unit: the section grows, and every offset after it moves
    by the difference."""
    _, at, length = section_entries(d)[SEC_TERM_INDEX]
    _, end = read_varint(d, at)
    head = d[at:end] if head is None else head
    grown = d[:at] + head + d[end : at + length] + tail + d[at + length :]
    shift = len(head) - (end - at) + len(tail)
    table = u(d, 32, 8)
    for i in range(u(d, 12, 4)):
        entry = table + i * SECTION_ENTRY_LEN
        sid, offset, length = u(d, entry, 2), u(d, entry + 8, 8), u(d, entry + 16, 8)
        if sid == SEC_TERM_INDEX:
            put(grown, entry + 16, 8, length + shift)
        elif offset > at:
            put(grown, entry + 8, 8, offset + shift)
    _, offsets_at, offsets_len = section_entries(grown)[SEC_TERM_BLOCK_OFFSETS]
    for i in range(offsets_len // 8):
        put(grown, offsets_at + i * 8, 8, u(grown, offsets_at + i * 8, 8) + shift)
    _, payload_at, _ = section_entries(grown)[SEC_PAYLOAD_OFFSETS]
    for i in range(u(grown, payload_at + 8, 4) + 1):
        base = payload_at + 12 + i * 8
        put(grown, base, 8, u(grown, base, 8) + shift)
    return grown


def retagged(d, sid, to):
    """The table entry for `sid` given another ID, which stays in order."""
    at, _, _ = section_entries(d)[sid]
    put(d, at, 2, to)
    return d


def recoded(d, sid, codec):
    at, _, _ = section_entries(d)[sid]
    assert d[at + 2] == 0
    return set_byte(d, at + 2, codec)


def resized(d, sid, length):
    at, _, _ = section_entries(d)[sid]
    put(d, at + 16, 8, length)
    return d


def malformed_postings_not_raw(d):
    return recoded(d, SEC_POSTINGS, 1)


def malformed_positions_not_raw(d):
    return recoded(d, SEC_POSITIONS, 1)


def malformed_positions_not_raw_unflagged(_):
    # Built: `dict`, which has no positions and no HAS_POSITIONS, with a
    # positions section all the same, in codec 1. A reader that looks for
    # positions only when the flag says so would read the file; the table
    # saying a positions section is not raw is refused whatever the flags.
    data, _ = build(
        documents=DICT_DOCUMENTS,
        decimals=6,
        corpus_name="dict.corpus.txt",
        tokenizer_id="identity",
        columns=[("importance", 0, [40, 90, 85, 70, 60])],
        extra={SEC_POSITIONS: b"\x00"},
    )
    d = bytearray(data)
    assert not u(d, 10, 2) & FLAG_HAS_POSITIONS
    return recoded(d, SEC_POSITIONS, 1)


def malformed_postings_missing(d):
    # 0x0021 is between the postings and the payload, and unassigned.
    return retagged(d, SEC_POSTINGS, 0x0021)


def malformed_positions_missing(d):
    # HAS_POSITIONS is set; 0x0061 is unassigned, and still last.
    return retagged(d, SEC_POSITIONS, 0x0061)


def malformed_run_outside_section(d):
    # `tokyo`'s run is the four bytes of the postings section, whose stated
    # length now ends a byte before it does. The byte is still in the file.
    offset, length = entry_fields(d, "tokyo")["postings"]
    _, at, size = section_entries(d)[SEC_POSTINGS]
    assert (offset, length) == (at, size)
    return resized(d, SEC_POSTINGS, size - 1)


def malformed_term_block_outside_section(d):
    # The term blocks section ends a byte before the last block does.
    _, _, size = section_entries(d)[SEC_TERM_BLOCKS]
    return resized(d, SEC_TERM_BLOCKS, size - 1)


def malformed_term_block_offsets_repeat(d):
    # Block 1 empty, and block 0 running on through it: `tokyo`, in block 2,
    # is found as before, so only checking the offsets turns this away.
    _, at, _ = section_entries(d)[SEC_TERM_BLOCK_OFFSETS]
    put(d, at + 8, 8, u(d, at + 16, 8))
    return d


def malformed_payload_offsets_repeat(d):
    _, at, _ = section_entries(d)[SEC_PAYLOAD_OFFSETS]
    put(d, at + 12 + 8, 8, u(d, at + 12, 8))
    return d


def malformed_term_block_offsets_longer(d):
    # Eight bytes more than `block_count + 1` offsets, which are the payload
    # offsets' first eight.
    _, _, size = section_entries(d)[SEC_TERM_BLOCK_OFFSETS]
    return resized(d, SEC_TERM_BLOCK_OFFSETS, size + 8)


def malformed_payload_offsets_longer(d):
    _, _, size = section_entries(d)[SEC_PAYLOAD_OFFSETS]
    return resized(d, SEC_PAYLOAD_OFFSETS, size + 8)


def malformed_docs_per_block_zero(d):
    _, at, _ = section_entries(d)[SEC_PAYLOAD_OFFSETS]
    put(d, at + 4, 4, 0)
    return d


def malformed_doc_lengths_trailing(d):
    # The one group at width 0: four lengths of zero in no bytes, and then
    # the byte that held them, which nothing accounts for.
    _, at, _ = section_entries(d)[SEC_DOC_LENGTHS]
    assert d[at] == 2
    return set_byte(d, at, 0)


def malformed_doc_lengths_cut_short(d):
    # The group's width, and none of its one byte of values.
    _, _, size = section_entries(d)[SEC_DOC_LENGTHS]
    assert size == 2
    return resized(d, SEC_DOC_LENGTHS, 1)


def malformed_column_name_not_utf8(_):
    # Built, with a second column beside `importance`, and that column's name
    # then given a byte no UTF-8 has: the column asked for is well named, so a
    # reader that decoded names lossily would answer.
    data, _ = build(
        documents=DICT_DOCUMENTS,
        decimals=6,
        corpus_name="dict.corpus.txt",
        tokenizer_id="identity",
        columns=[("importance", 0, [40, 90, 85, 70, 60]), ("rank", 0, [1, 2, 3, 4, 5])],
    )
    d = bytearray(data)
    _, at, length = section_entries(d)[SEC_DOC_ATTRIBUTES]
    where = d.index(b"rank", at, at + length)
    return set_byte(d, where, 0xFF)


def malformed_positions_without_freqs(d):
    flags = u(d, 10, 2)
    assert flags & FLAG_HAS_POSITIONS and flags & FLAG_HAS_FREQS
    put(d, 10, 2, flags & ~FLAG_HAS_FREQS)
    return d


def malformed_completion_order(d):
    # The entry for E6, the first byte of `東` and of `東北`, becomes 00: after
    # every `b` and `t` entry, a prefix that sorts before them.
    at = completion_entry(d, b"\xe6")["key"]
    shared, pos = read_varint(d, at)
    _, pos = read_varint(d, pos)
    assert shared == 0 and d[pos] == 0xE6
    return set_byte(d, pos, 0x00)


def malformed_completion_past_index(d):
    # The `bl` entry lists Black Sea, document 0, first: zigzag(0) = 0.
    # zigzag(6) = 12 names document 6 of 6.
    at = completion_entry(d, "bl")["docs"][0]
    assert d[at] == 0
    return set_byte(d, at, 12)


def malformed_completion_twice(d):
    # The `bl` entry's second document is Black Forest, one after the first:
    # zigzag(1) = 2. zigzag(0) = 0 lists Black Sea again.
    at = completion_entry(d, "bl")["docs"][1]
    assert d[at] == 2
    return set_byte(d, at, 0)


def malformed_unassigned_postings_codec(d):
    # `tokyo`'s run in `names` begins with codec 0; 1 is unassigned.
    offset, _ = entry_fields(d, "tokyo")["postings"]
    assert d[offset] == 0
    return set_byte(d, offset, 1)


def malformed_unknown_section_codec(d):
    # The term blocks are stored raw; codec 3 is not one this version defines.
    at, _, _ = section_entries(d)[SEC_TERM_BLOCKS]
    assert d[at + 2] == 0
    return set_byte(d, at + 2, 3)


def malformed_unknown_payload_codec(d):
    _, at, _ = section_entries(d)[SEC_PAYLOAD_OFFSETS]
    assert d[at] == PAYLOAD_OPAQUE
    return set_byte(d, at, 2)


def malformed_digest_length(d):
    # The digest section said to be a byte short: 32 rather than 33.
    at, _, length = section_entries(d)[SEC_DIGEST]
    assert length == DIGEST_LEN
    put(d, at + 16, 8, DIGEST_LEN - 1)
    return d


def built_dict_with_tokenizer(tokenizer):
    # Built rather than edited: `dict`, its metadata's tokenizer replaced.
    data, _ = build(
        documents=DICT_DOCUMENTS,
        decimals=6,
        corpus_name="dict.corpus.txt",
        tokenizer_id="identity",
        columns=[("importance", 0, [40, 90, 85, 70, 60])],
        meta={"tokenizer": tokenizer},
    )
    return bytearray(data)


def malformed_tokenizer_no_id(_):
    # A tokenizer with params and no id (SPEC.md 6).
    return built_dict_with_tokenizer({"params": {}})


def malformed_tokenizer_id_empty(_):
    # A tokenizer whose id is empty text, which names none (SPEC.md 6).
    return built_dict_with_tokenizer({"id": "", "params": {}})


def malformed_term_block_out_of_order(d):
    # `tiny`'s second block holds `osaka` then `shibuya`, which shares nothing
    # with it; as `ahibuya` it sorts before it. Asked for `shibuya`, a reader
    # that does not check the order finds nothing and says nothing.
    fields = entry_fields(d, "osaka")
    block_at = u(d, section_entries(d)[SEC_TERM_BLOCK_OFFSETS][1] + fields["ordinal"] * 8, 8)
    at = d.index(b"shibuya", block_at)
    assert d[at - 2 : at] == bytes([0, 7]), d[at - 2 : at]
    return set_byte(d, at, ord("a"))


def malformed_table_length_huge(d):
    # A section table of 4 GiB, starting where it does, in a file of a few
    # hundred bytes: refused before it is read, and before anything is sized
    # from it (SPEC.md 8).
    put(d, 40, 4, 0xFFFFFFFF)
    return d


def malformed_column_twice(_):
    # Built rather than edited: two columns by one name.
    data, _ = build(
        documents=DICT_DOCUMENTS,
        decimals=6,
        corpus_name="dict.corpus.txt",
        tokenizer_id="identity",
        columns=[("importance", 0, [40, 90, 85, 70, 60]), ("importance", 0, [1, 2, 3, 4, 5])],
    )
    return bytearray(data)


def renamed_in_profile(d, old, new):
    # A key of the metadata's profile renamed in place, to a name of the same
    # length that sorts where it did, so that the CBOR stays canonical.
    _, at, length = section_entries(d)[SEC_META]
    meta = bytes(d[at : at + length])
    start = meta.index(cbor("profile"))
    key = cbor(old)
    found = meta.index(key, start)
    d[at + found : at + found + len(key)] = cbor(new)
    return d


def malformed_profile_no_id(d):
    # `id` renamed `ix`: a profile, and no identifier (SPEC.md 6).
    return renamed_in_profile(d, "id", "ix")


def malformed_profile_no_params(d):
    # `params` renamed `paramz`: a profile, and no parameters (SPEC.md 6).
    return renamed_in_profile(d, "params", "paramz")


def malformed_chunk_index_alone(d):
    # The chunks' table entry renamed to 0x0036, which this version does not
    # define and the table still sorts after 0x0034: a chunk index, and no
    # chunks.
    at, _, _ = section_entries(d)[SEC_PAYLOAD_OFFSET_CHUNKS]
    put(d, at, 2, 0x0036)
    return d


def malformed_chunk_holds_none(d):
    _, at, _ = section_entries(d)[SEC_PAYLOAD_OFFSET_INDEX]
    assert u(d, at + 12, 4) == 3
    put(d, at + 12, 4, 0)
    return d


def malformed_chunk_past_payload(d):
    # The second chunk places block 3 alone: its first offset, then one length
    # of one byte. 127 bytes runs past the end of the payload section.
    _, index_at, _ = section_entries(d)[SEC_PAYLOAD_OFFSET_INDEX]
    second = u(d, index_at + 24, 8)
    _, payload_at, payload_len = section_entries(d)[SEC_PAYLOAD]
    assert u(d, second, 8) + d[second + 8] == payload_at + payload_len
    return set_byte(d, second + 8, 127)


def malformed_chunk_both_forms(d):
    # The document lengths' entry renamed to 0x0031, which still sorts between
    # 0x0030 and 0x0034: resident offsets and chunks both.
    at, _, _ = section_entries(d)[SEC_DOC_LENGTHS]
    put(d, at, 2, SEC_PAYLOAD_OFFSETS)
    return d


def malformed_chunk_overlap(d):
    # The second chunk's block 3 said to begin a byte early, inside block 2.
    # Every block still lies in the payload section; only the chunks
    # disagree, which a reader holding both sees.
    _, index_at, _ = section_entries(d)[SEC_PAYLOAD_OFFSET_INDEX]
    second = u(d, index_at + 24, 8)
    put(d, second, 8, u(d, second, 8) - 1)
    return d


def malformed_chunk_zero_length(d):
    # The first chunk's first length, block 0's, becomes zero.
    _, index_at, _ = section_entries(d)[SEC_PAYLOAD_OFFSET_INDEX]
    first = u(d, index_at + 16, 8)
    assert 0 < d[first + 8] < 128
    return set_byte(d, first + 8, 0)


# name: (the fixture it is made from, how)
MALFORMED = {
    "bad-magic": ("tiny", malformed_bad_magic),
    "unknown-major": ("tiny", malformed_unknown_major),
    "table-past-end": ("tiny", malformed_table_past_end),
    "section-count-huge": ("tiny", malformed_section_count_huge),
    "section-past-end": ("tiny", malformed_section_past_end),
    "block-past-end": ("tiny", malformed_block_past_end),
    "block-count-huge": ("tiny", malformed_block_count_huge),
    "term-index-out-of-order": ("tiny", malformed_term_index_out_of_order),
    "implied-doc-freq": ("tiny", malformed_implied_doc_freq),
    "implied-past-index": ("dict", malformed_implied_past_index),
    "inline-doc-freq-zero": ("tiny", malformed_inline_doc_freq_zero),
    "inline-past-index": ("tiny", malformed_inline_past_index),
    "run-past-index": ("names", malformed_run_past_index),
    "unit-length": ("dict-deflate", malformed_unit_length),
    "unit-length-huge": ("dict-deflate", malformed_unit_length_huge),
    "positions-without-freqs": ("tiny", malformed_positions_without_freqs),
    "completion-order": ("names", malformed_completion_order),
    "completion-past-index": ("names", malformed_completion_past_index),
    "completion-twice": ("names", malformed_completion_twice),
    "column-twice": ("dict", malformed_column_twice),
    "unassigned-postings-codec": ("names", malformed_unassigned_postings_codec),
    "unknown-section-codec": ("tiny", malformed_unknown_section_codec),
    "unknown-payload-codec": ("tiny", malformed_unknown_payload_codec),
    "digest-length": ("tiny", malformed_digest_length),
    "chunk-index-alone": ("tiny-chunked", malformed_chunk_index_alone),
    "chunk-holds-none": ("tiny-chunked", malformed_chunk_holds_none),
    "chunk-past-payload": ("tiny-chunked", malformed_chunk_past_payload),
    "chunk-both-forms": ("tiny-chunked", malformed_chunk_both_forms),
    "chunk-overlap": ("tiny-chunked", malformed_chunk_overlap),
    "chunk-zero-length": ("tiny-chunked", malformed_chunk_zero_length),
    "profile-no-id": ("cover", malformed_profile_no_id),
    "profile-no-params": ("cover", malformed_profile_no_params),
    "postings-not-raw": ("tiny", malformed_postings_not_raw),
    "positions-not-raw": ("tiny", malformed_positions_not_raw),
    "positions-not-raw-unflagged": ("dict", malformed_positions_not_raw_unflagged),
    "postings-missing": ("tiny", malformed_postings_missing),
    "positions-missing": ("tiny", malformed_positions_missing),
    "run-outside-section": ("tiny", malformed_run_outside_section),
    "term-block-outside-section": ("tiny", malformed_term_block_outside_section),
    "term-block-offsets-repeat": ("tiny", malformed_term_block_offsets_repeat),
    "payload-offsets-repeat": ("tiny", malformed_payload_offsets_repeat),
    "term-block-offsets-longer": ("tiny", malformed_term_block_offsets_longer),
    "payload-offsets-longer": ("tiny", malformed_payload_offsets_longer),
    "docs-per-block-zero": ("tiny", malformed_docs_per_block_zero),
    "doc-lengths-trailing": ("tiny", malformed_doc_lengths_trailing),
    "doc-lengths-cut-short": ("tiny", malformed_doc_lengths_cut_short),
    "varint-overlong": ("dict-deflate", malformed_varint_overlong),
    "unit-trailing-bytes": ("dict-deflate", malformed_unit_trailing_bytes),
    "column-name-not-utf8": ("dict", malformed_column_name_not_utf8),
    "tokenizer-no-id": ("dict", malformed_tokenizer_no_id),
    "tokenizer-id-empty": ("dict", malformed_tokenizer_id_empty),
    "term-block-out-of-order": ("tiny", malformed_term_block_out_of_order),
    "table-length-huge": ("tiny", malformed_table_length_huge),
}


def ask(data, case):
    """Asks this script's reader the case's question of `data`.

    It reads neither compressed sections nor attribute columns, so a case that
    depends on them is not asked here; the readers in the repository are.
    """
    if "query" in case:
        search(data, [case["query"]])
    else:
        complete(data, case["prefix"], case["limit"])


def build_malformed(check_only, stale):
    import tomllib

    with open(HERE.parent / "cases.toml", "rb") as f:
        cases = {c["name"]: c for c in tomllib.load(f).get("malformed", [])}
    assert set(cases) == set(MALFORMED), (
        "cases.toml and MALFORMED disagree",
        sorted(set(cases) ^ set(MALFORMED)),
    )
    out = HERE / "malformed"
    out.mkdir(exist_ok=True)
    for name, (base, mutate) in MALFORMED.items():
        case = cases[name]
        assert case["fixture"] == f"malformed/{name}", name
        data = bytes(mutate(bytearray((HERE / f"{base}.mokuji").read_bytes())))
        assert data != (HERE / f"{base}.mokuji").read_bytes(), name
        if base != "dict-deflate" and "attribute" not in case:
            try:
                ask(data, case)
                accepted = True
            except Exception:  # how this script's reader refuses a file
                accepted = False
            assert not accepted, f"{name}: this script's own reader accepts it"
        path = out / f"{name}.mokuji"
        if check_only:
            if not path.exists() or path.read_bytes() != data:
                stale.append(f"malformed/{name}.mokuji")
            continue
        path.write_bytes(data)
    if check_only and not any(s.startswith("malformed/") for s in stale):
        print(f"malformed/ is current ({len(MALFORMED)} files)")
    elif not check_only:
        print(f"wrote {len(MALFORMED)} files to malformed/")


def agree_with_cases():
    """The payload and pair cases here are cases.toml's, so that what this
    script checks is what the readers are held to."""
    import tomllib

    with open(HERE.parent / "cases.toml", "rb") as f:
        tables = tomllib.load(f)
    built = {spec["name"] for spec in FIXTURES}
    here = {
        (spec["name"], tuple(docs), tuple(payloads), reads)
        for spec in FIXTURES
        for docs, payloads, reads in spec.get("payload_cases", [])
    }
    there = {
        (c["fixture"], tuple(c["docs"]), tuple(c["payloads"]), c["reads"])
        for c in tables.get("payload", [])
        if c["fixture"] in built
    }
    assert here == there, ("payload cases disagree with cases.toml", here ^ there)
    pairs = {(c["fixture"], c["source"], c["holds"], c["reads"]) for c in tables.get("pair", [])}
    assert pairs == set(PAIR_CASES), ("pair cases disagree with cases.toml", pairs ^ set(PAIR_CASES))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="verify, do not write")
    args = parser.parse_args()

    stale = []
    built_now = {}
    for spec in FIXTURES:
        name = spec["name"]
        corpus_name = f"{name}.corpus.txt"
        (HERE / corpus_name).write_text(
            "".join(f"{text}\t{payload}\n" for text, payload in spec["documents"])
        )
        data, regions = build(
            documents=spec["documents"],
            decimals=spec["decimals"],
            corpus_name=corpus_name,
            tokenizer_id=spec["tokenizer_id"],
            doc_lengths=spec.get("doc_lengths", False),
            columns=spec.get("columns"),
            positions=spec.get("positions", False),
            extra=spec.get("extra"),
            completions=spec.get("completions"),
            license=spec.get("license"),
            inline=spec.get("inline_postings", INLINE_POSTINGS),
            binds=[(n, built_now[n]) for n in spec.get("binds", [])],
            docs_per_block=spec.get("docs_per_block", DOCS_PER_PAYLOAD_BLOCK),
            offset_chunk=spec.get("offset_chunk"),
            meta=spec.get("meta"),
        )
        built_now[name] = data
        # Every case is checked here as well as in cases.toml, so that a change
        # to a fixture cannot quietly invalidate the expectations the other
        # implementations are held to.
        check(spec, data)

        dump = hexdump(data, regions)
        if args.check:
            if (HERE / f"{name}.mokuji").read_bytes() != data:
                stale.append(f"{name}.mokuji")
            elif (HERE / f"{name}.hex").read_text() != dump:
                stale.append(f"{name}.hex")
            else:
                print(f"{name} is current ({len(data)} bytes)")
            continue

        (HERE / f"{name}.mokuji").write_bytes(data)
        (HERE / f"{name}.hex").write_text(dump)
        print(f"wrote {name}.mokuji ({len(data)} bytes) and {name}.hex")

    # `names` with one byte more at the end, which no section covers.
    longer = built_now["names"] + b"\0"
    assert digest_of(longer) == digest_of(built_now["names"])
    built_now["names-longer"] = longer
    if args.check:
        if (HERE / "names-longer.mokuji").read_bytes() != longer:
            stale.append("names-longer.mokuji")
        else:
            print(f"names-longer is current ({len(longer)} bytes)")
    else:
        (HERE / "names-longer.mokuji").write_bytes(longer)
        print(f"wrote names-longer.mokuji ({len(longer)} bytes)")

    for name, other, expected, expected_reads in PAIR_CASES:
        ok, reads = bound(built_now[name], built_now[other])
        assert ok == expected, (name, other, ok)
        assert reads == expected_reads, (name, other, reads)

    # `tiny` with the magic files were written with before it lost its
    # version, which a 0.x reader still reads (SPEC.md Appendix A). Everything
    # after the magic is `tiny`'s, so it answers what `tiny` answers.
    v0 = bytearray((HERE / "tiny.mokuji").read_bytes())
    v0[0:8] = MAGIC_V0
    v0 = bytes(v0)
    tiny = next(spec for spec in FIXTURES if spec["name"] == "tiny")
    check(tiny, v0)
    if args.check:
        if (HERE / "tiny-v0.mokuji").read_bytes() != v0:
            stale.append("tiny-v0.mokuji")
        else:
            print(f"tiny-v0 is current ({len(v0)} bytes)")
    else:
        (HERE / "tiny-v0.mokuji").write_bytes(v0)
        print(f"wrote tiny-v0.mokuji ({len(v0)} bytes)")

    # `tiny-extra` with everything a reader is to ignore, or to read whatever
    # its value, set where the writer would have left it plain (SPEC.md 2,
    # 5.2, 5.4.1, 6): so it answers what `tiny-extra` answers.
    extra = next(spec for spec in FIXTURES if spec["name"] == "tiny-extra")
    lenient = lenient_of(
        build(
            documents=extra["documents"],
            decimals=extra["decimals"],
            corpus_name="tiny-extra.corpus.txt",
            tokenizer_id=extra["tokenizer_id"],
            doc_lengths=True,
            positions=True,
            extra=extra["extra"],
            table_slack=8,
            meta=LENIENT_META,
        )[0]
    )
    check(extra, lenient)
    meta = decode_cbor(load_resident(CountingFile(lenient))[2][SEC_META])
    assert meta["attrs"] == {"note": None, "ratio": 0.5, "public": True}, meta["attrs"]
    if args.check:
        if (HERE / "tiny-lenient.mokuji").read_bytes() != lenient:
            stale.append("tiny-lenient.mokuji")
        else:
            print(f"tiny-lenient is current ({len(lenient)} bytes)")
    else:
        (HERE / "tiny-lenient.mokuji").write_bytes(lenient)
        print(f"wrote tiny-lenient.mokuji ({len(lenient)} bytes)")

    # The collection, from the fixtures just built.
    built = {name: (HERE / f"{name}.mokuji").read_bytes() for name, _, _ in COLLECTION}
    for prefix, limit, expected, expected_reads, *about in COLLECTION_CASES:
        # Restricted to a place, the collection is its segments whose region
        # includes it and those with none, in the same order (MANIFEST.md 7).
        # Segment numbers in results are positions in the restricted list.
        segments = [
            (built[name], deletes)
            for name, deletes, region in COLLECTION
            if not about or region is None or set(region) & set(about[0])
        ]
        got, reads = collection_complete(segments, prefix, limit)
        assert got == expected, ("collection", prefix, got, expected)
        assert reads == expected_reads, ("collection", prefix, reads, expected_reads)
    manifest = json.dumps(
        {
            "mokuji_manifest": "0.1",
            "generation": 1,
            "segments": [
                {
                    "path": f"{name}.mokuji",
                    "content_hash": "sha2-256:" + hashlib.sha256(built[name]).hexdigest(),
                    "length": len(built[name]),
                    **({"deletes": deletes} if deletes else {}),
                    **({"region": {"countries": region}} if region else {}),
                    **(
                        {
                            "companions": [
                                {
                                    "path": f"{path}.mokuji",
                                    "content_hash": "sha2-256:"
                                    + hashlib.sha256(built_now[path]).hexdigest(),
                                    "length": len(built_now[path]),
                                    "kind": kind,
                                }
                                for segment, path, kind in COMPANIONS
                                if segment == name
                            ]
                        }
                        if any(segment == name for segment, _, _ in COMPANIONS)
                        else {}
                    ),
                }
                for name, deletes, region in COLLECTION
            ],
        },
        indent=2,
        ensure_ascii=False,
    ) + "\n"
    if args.check:
        if (HERE / "collection.json").read_text() != manifest:
            stale.append("collection.json")
        else:
            print("collection.json is current")
    else:
        (HERE / "collection.json").write_text(manifest)
        print("wrote collection.json")

    build_malformed(args.check, stale)
    agree_with_cases()

    if stale:
        sys.exit(f"stale: {', '.join(stale)}; re-run this script")


if __name__ == "__main__":
    main()
