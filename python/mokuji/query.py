# Questions that take more than one lookup, answered from the primitives of
# MokujiIndex: a prefix that falls back to the longest term a query begins
# with, and the polygons holding a point, from a file of geohash coverings.
# The same as js/src/query.ts.

import math
import re
from dataclasses import dataclass

from .reader import MokujiError, _check_limit, _field


@dataclass
class PrefixHit:
    """One document `lookup_prefix` found. `match` is `exact` for the term
    asked for, `prefix` for one that begins with it, `within` for the longest
    term a reading begins with: what was asked lies within it."""

    term: str
    doc: int
    # Bytes when `payload_as="bytes"` was asked.
    payload: str | bytes
    match: str


def lookup_prefix(index, normalized, limit=20, readings=(), *, payload_as="text"):
    """The terms that begin with `normalized`, as many as `limit` documents,
    or, when none does, the longest term that one of `readings` begins with.

    The fallback is for keys that a query runs past: an address typed with its
    block and lot after the town, when the file keys towns, finds the town.
    Every prefix of every reading, from two characters to one fewer than the
    reading, is looked up at once; prefixes of one string fall in one or two
    dictionary blocks, read together. `normalized` and `readings` are already
    normalized, as the file's tokenizer does (`index.normalize`).
    `payload_as="bytes"` gives the payloads as the bytes stored.

    `limit` counts documents, unlike `index.lookup`'s, which counts terms. A
    limit of zero is asked for nothing, and reads nothing, the fallback
    included; a negative one is refused with ValueError.
    """
    if payload_as not in ("text", "bytes"):
        raise ValueError('payload_as is "text" or "bytes"')
    _check_limit(limit)
    if limit == 0:
        # Nothing can be shown, so nothing is worth a read.
        return []
    entries = index.prefix(normalized, limit)
    within = False
    if not entries and readings:
        prefixes = list(dict.fromkeys(r[:n] for r in readings for n in range(2, len(r))))
        found = index.exact_many(prefixes) if prefixes else []
        longest = -1
        for i, entry in enumerate(found):
            if entry and (longest < 0 or len(prefixes[i]) > len(prefixes[longest])):
                longest = i
        if longest >= 0:
            entries = [found[longest]]
            within = True
    postings = index.postings_span(entries)
    hits = []
    for entry, run in zip(entries, postings):
        term = entry.term.decode(errors="replace")
        match = "within" if within else "exact" if term == normalized else "prefix"
        hits.extend((term, doc, match) for doc in run.docs)
    shown = hits[:limit]
    docs = [doc for _, doc, _ in shown]
    payloads = index.payload_bytes(docs) if payload_as == "bytes" else index.payload_span(docs)
    return [PrefixHit(term, doc, payload, match) for (term, doc, match), payload in zip(shown, payloads)]


# --- geohash coverings -------------------------------------------------------
#
# A file in the shape demo/reverse builds: each polygon is a document, keyed by
# the geohash cells that cover it, coarse in its interior and fine along its
# boundary, with its label and rings as payload (`label|rings`). The format has
# no opinion about geohashes; the file says how it was built in the parameters
# of its `geohash-cover` profile (PROFILES.md, SPEC.md §6), or, in a file
# written before the registry, in its `attrs`, and this reads them.

_BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz"


def geohash(lat, lon, precision):
    """The geohash cell of `precision` characters holding (lat, lon)."""
    lon_lo, lon_hi, lat_lo, lat_hi = -180.0, 180.0, -90.0, 90.0
    out = []
    code = 0
    for i in range(precision * 5):
        if i % 2 == 0:
            mid = (lon_lo + lon_hi) / 2
            code = code * 2 + (lon >= mid)
            if lon >= mid:
                lon_lo = mid
            else:
                lon_hi = mid
        else:
            mid = (lat_lo + lat_hi) / 2
            code = code * 2 + (lat >= mid)
            if lat >= mid:
                lat_lo = mid
            else:
                lat_hi = mid
        if i % 5 == 4:
            out.append(_BASE32[code])
            code = 0
    return "".join(out)


def cells_around(lat, lon, precision, nearest=False):
    """The cells to look in around a point, the point's own first, for a file
    keyed by geohash cells of one precision: a point near its cell's edge has
    neighbours across it. The cell and the eight around it; or, `nearest`, the
    cell and the three on the side of the point within it, which still reach
    half a cell in every direction. Longitude wraps at the antimeridian; past a
    pole there are no cells, and fewer come back."""
    # Coordinates are taken to be finite and the precision one a geohash has;
    # past those the four readers part, as `geohash` lets them, unchecked.
    # A cell's size: 5 bits a character, longitude taking the odd one.
    bits = 5 * precision
    lon_bits = (bits + 1) // 2
    h = 180 / 2 ** (bits - lon_bits)
    w = 360 / 2 ** lon_bits
    # The centre of the point's cell. A neighbour is a whole cell from it, so
    # its point lands mid-cell, never on a boundary.
    c_lat = (math.floor((lat + 90) / h) + 0.5) * h - 90
    c_lon = (math.floor((lon + 180) / w) + 0.5) * w - 180
    rows = [0, 1 if lat >= c_lat else -1] if nearest else [-1, 0, 1]
    cols = [0, 1 if lon >= c_lon else -1] if nearest else [-1, 0, 1]
    out = [geohash(lat, lon, precision)]
    for dy in rows:
        for dx in cols:
            y = c_lat + dy * h
            if y < -90 or y > 90:
                continue
            x = math.fmod(c_lon + dx * w + 540, 360) - 180
            cell = geohash(y, x, precision)
            if cell not in out:
                out.append(cell)
    return out


def _declared(index):
    """Where a file says how its coverings were built: ("profile", params) for
    a file following `geohash-cover` (PROFILES.md), ("attrs", attrs or None)
    for a file with no profile, which says it in the `attrs` files carried
    before the registry, or None for a file following another profile, which
    says nothing here."""
    profile = index.profile
    if profile is None:
        attrs = _field(index.meta, "attrs")
        return ("attrs", attrs if isinstance(attrs, dict) else None)
    if profile.id == "geohash-cover":
        return ("profile", profile.params)
    return None


def _sane_precision(p):
    # A bool is an int to Python, and not a precision.
    return isinstance(p, int) and not isinstance(p, bool) and 1 <= p <= 12


def _geometry_scale(declared):
    """`delta-int-1e<n>`, `n` from 0 to 12, as integers per degree."""
    m = re.fullmatch(r"delta-int-1e([0-9]{1,2})", declared, re.ASCII) if isinstance(declared, str) else None
    return 10 ** int(m.group(1)) if m and int(m.group(1)) <= 12 else None


def precisions_of(index):
    """The geohash precisions the file is keyed at, or None when it does not
    say: `precisions` of its `geohash-cover` profile, ascending, or the older
    `geohash-precisions` attr (`5,6,7`)."""
    declared = _declared(index)
    if declared is None:
        return None
    where, params = declared
    if where == "profile":
        items = params.get("precisions")
        if not isinstance(items, list) or not items or not all(_sane_precision(p) for p in items):
            return None
        if any(a >= b for a, b in zip(items, items[1:])):
            return None
        return list(items)
    text = _field(params, "geohash-precisions")
    if not isinstance(text, str):
        return None
    parts = [p.strip() for p in text.split(",")]
    if not all(re.fullmatch(r"[0-9]+", p, re.ASCII) and 0 < int(p) <= 12 for p in parts):
        return None
    return [int(p) for p in parts]


def scale_of(index):
    """Integers per degree the rings are stored in, or None when the file does
    not say: `geometry` of its profile, or the older `geometry` attr, either as
    `delta-int-1e5`."""
    declared = _declared(index)
    if declared is None:
        return None
    return _geometry_scale(_field(declared[1], "geometry"))


def fields_of(index):
    """The names of the fields a label is cut into at U+001F, or None when a
    label is one name: `fields` of its profile, or the older `payload-fields`
    attr (`CODE,NAME`)."""
    declared = _declared(index)
    if declared is None:
        return None
    where, params = declared
    if where == "profile":
        items = params.get("fields")
        if not isinstance(items, list) or not items or not all(isinstance(f, str) for f in items):
            return None
        return list(items)
    text = _field(params, "payload-fields")
    return [f.strip() for f in text.split(",")] if isinstance(text, str) and text else None


_INTEGER = re.compile(r"[+-]?[0-9]+", re.ASCII)


def decode_rings(text, scale):
    """Rings as `geometry=delta-int-1e…` writes them: `;` between rings, each
    the first vertex then the difference from the vertex before, in integers
    of 1/`scale` degree, without the closing vertex, which is put back. Each
    ring is a list of `(lon, lat)`, closed. A ring of an odd number of values
    is refused (PROFILES.md, `geohash-cover`): its last is half a vertex. An
    empty ring, as a payload without rings has, is no vertices."""
    rings = []
    for part in text.split(";"):
        # ASCII whitespace only, as every reader takes it.
        values = part.split(",") if part.strip(" \t\n\r") else []
        if len(values) % 2:
            raise MokujiError("a ring holds half a vertex")
        ring = []
        x = y = 0
        for i in range(0, len(values) - 1, 2):
            dx, dy = values[i].strip(), values[i + 1].strip()
            # ASCII digits only: `int` would also take `1_000` and other
            # scripts' digits, which no other reader does.
            if not (_INTEGER.fullmatch(dx) and _INTEGER.fullmatch(dy)):
                raise MokujiError("rings are not integers")
            x += int(dx)
            y += int(dy)
            ring.append((x / scale, y / scale))
        if ring:
            ring.append(ring[0])
        rings.append(ring)
    return rings


def contains(rings, x, y):
    """Whether (x, y) is inside, even-odd over every ring, so a hole is outside."""
    inside = False
    for ring in rings:
        for (x1, y1), (x2, y2) in zip(ring, ring[1:]):
            if (y1 > y) != (y2 > y) and x < x1 + (y - y1) * (x2 - x1) / (y2 - y1):
                inside = not inside
    return inside


@dataclass
class Polygon:
    doc: int
    # The payload before its rings.
    label: str
    # The label cut at U+001F and named by the file's `fields`, or None when the
    # file names no fields.
    fields: dict | None
    rings: list


@dataclass
class Located:
    # The point's cell, at the finest precision the file is keyed at.
    cell: str
    # How many polygons the cells named, before the point was tested.
    candidates: int
    # The ones holding the point.
    inside: list


def locate(index, lat, lon, precisions=None, scale=None):
    """The polygons holding (lat, lon), from a file of geohash coverings.

    Every precision is looked up, not only the finest that matches, since a
    point can be in one polygon's coarse interior cell and another's fine
    boundary cell at once. The cells are prefixes of one string, so they fall
    in neighbouring dictionary blocks, read together; the candidates' rings
    come with their payload, and an even-odd test settles them. Raises for a
    file that does not say its precisions and geometry, unless they are given.
    """
    # What the caller says counts only when it says something: no precisions,
    # or a scale that is not a positive number, defer to the file.
    if precisions is not None and len(precisions) > 0:
        if not all(isinstance(p, int) and not isinstance(p, bool) and 1 <= p <= 12 for p in precisions):
            raise MokujiError("the file does not say its geohash precisions and geometry scale")
    else:
        precisions = precisions_of(index)
    if not (isinstance(scale, (int, float)) and not isinstance(scale, bool) and math.isfinite(scale) and scale > 0):
        scale = scale_of(index)
    if not precisions or not scale:
        if index.profile is not None and index.profile.id != "geohash-cover":
            raise MokujiError(f"the file follows the profile {index.profile.id}, not geohash-cover")
        raise MokujiError("the file does not say its geohash precisions and geometry scale")
    names = fields_of(index)
    cell = geohash(lat, lon, max(precisions))
    found = [e for e in index.exact_many([cell[:p] for p in precisions]) if e is not None]
    # One entry at a time: the cells' runs need not be near each other, and
    # one span from the first to the last would read what lies between.
    docs = sorted({doc for e in found for doc in index.postings_span([e])[0].docs})
    payloads = index.payload_span(docs)
    polygons = []
    for doc, payload in zip(docs, payloads):
        label, _, geometry = payload.partition("|")
        values = label.split("\x1f")
        fields = {name: values[j] if j < len(values) else "" for j, name in enumerate(names)} if names else None
        polygons.append(Polygon(doc, label, fields, decode_rings(geometry, scale)))
    return Located(cell, len(polygons), [p for p in polygons if contains(p.rings, lon, lat)])
