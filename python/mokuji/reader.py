# A Mokuji reader for Python, with no dependencies beyond the standard library.
#
# This is the fourth implementation of SPEC.md, after the Rust crates, the
# Python fixture builder and the TypeScript reader, and it follows the last of
# those closely: the same API, the same ranking, the same read counts. Where the
# two differ it is because the specification asks for something the TypeScript
# reader does not do; README.md in this directory lists those places.
#
# It reads a file the way the format was designed to be read, a range at a
# time. A path is read with positional reads and a URL with Range requests, so
# a file of gigabytes costs what a query touches.

import bisect
import json
import math
import os
import re
import struct
import threading
import urllib.parse
import urllib.request
import warnings
import zlib
from dataclasses import dataclass, field

from .tokenizers import SPLITTERS, TOKENIZERS

MAGIC = b"MOKUJI\x00\x00"
# The magic of files written before it lost its version, which a 0.x reader
# still reads (SPEC.md Appendix A). Nothing writes it.
MAGIC_V0 = b"MOKUJIv0"
HEADER_LEN = 64
SECTION_ENTRY_LEN = 24

FLAG_HAS_PAYLOAD = 1 << 1
FLAG_HAS_FREQS = 1 << 2
FLAG_HAS_POSITIONS = 1 << 3

# A dictionary entry's `postings_len` when it states its postings itself
# (SPEC.md §5.3.4). No run is this short.
IMPLIED = 0
INLINE = 1

META = 0x0001
DIGEST = 0x0002
TERM_INDEX = 0x0010
TERM_BLOCKS = 0x0011
TERM_BLOCK_OFFSETS = 0x0012
COMPLETIONS = 0x0013
POSTINGS = 0x0020
PAYLOAD = 0x0030
PAYLOAD_OFFSETS = 0x0031
DOC_LENGTHS = 0x0032
DOC_ATTRIBUTES = 0x0033
# The payload offsets in chunks, in place of PAYLOAD_OFFSETS (SPEC.md
# §5.5.1a): where the chunks are, resident, and the chunks, each read when a
# query first needs it.
PAYLOAD_OFFSET_INDEX = 0x0034
PAYLOAD_OFFSET_CHUNKS = 0x0035
POSITIONS = 0x0060

# The first section identifier an application may use (SPEC.md §5.2), as the
# writer's `SECTION_APPLICATION_MIN` says.
APPLICATION_MIN = 0x8000

CODEC_RAW = 0
CODEC_DEFLATE = 1

PAYLOAD_OPAQUE = 0
PAYLOAD_DELTA_INTS = 1

# The digest section's length: the algorithm, then 32 bytes (SPEC.md §5.9).
DIGEST_LEN = 33
# The digest algorithm SHA-256, the one this version defines.
DIGEST_SHA2_256 = 1

# How much to ask for when opening. The resident set is sized to be fetched in
# one request; this is a reader's guess at how large that is, not a property of
# the format. Where the file's length is known before the first read, the guess
# is a 256th of it, between 16 KiB and 256 KiB. No share fits every file: of
# 126 files measured, the resident set was a median 0.2% of those of a
# megabyte or more and over 7% of a tenth of them. Of the rules compared, a
# 256th took the least time, modelled on links of 20 to 100 ms a round trip
# (tools/opening-read.py). Where the length is not
# known, as for a URL before the first response, the guess is 256 KiB.
OPEN_PREFIX = 256 * 1024
OPEN_PREFIX_MIN = 16 * 1024


def _open_prefix_length(length):
    """The opening read's length, for a file of `length` bytes if it is known."""
    if not isinstance(length, int) or isinstance(length, bool) or length < 0:
        return OPEN_PREFIX
    return min(length, max(OPEN_PREFIX_MIN, min(OPEN_PREFIX, length // 256)))

# The largest unit a file may declare. SPEC.md §5.6 fixes it at 2^30 and has
# every reader refuse a larger one before decompressing, so that readers
# accept the same files: it is not this reader's to raise or lower. §8 is why
# there is a bound at all: the length is read before any of the unit is checked.
MAX_UNIT = 1 << 30


class MokujiError(ValueError):
    """A file that is not one this reader can read, or that is malformed; or a
    query the file cannot answer."""


class NoColumnError(MokujiError):
    """A query named an attribute column the file does not carry."""

    def __init__(self, column):
        super().__init__(f"this index carries no attribute column called '{column}'")
        self.column = column


# --- results ----------------------------------------------------------------


@dataclass
class Stats:
    """What a query cost, so a caller can show it rather than claim it."""

    requests: int = 0
    bytes: int = 0


@dataclass(frozen=True)
class RequestInfo:
    """One range request, as reported to `on_request`."""

    offset: int
    length: int


@dataclass
class Postings:
    """One term's postings: ascending document IDs and their frequencies."""

    docs: list
    freqs: list


@dataclass
class TermEntry:
    """One dictionary entry (SPEC.md §5.3.4)."""

    term: bytes
    term_id: int
    doc_freq: int
    postings_offset: int
    # Bytes of the postings section the term's run occupies: zero when the
    # entry states its postings itself, implied or inline.
    postings_length: int
    # The postings, when the entry carries them inline.
    inline: Postings | None = None
    positions_offset: int | None = None
    positions_length: int | None = None


@dataclass(frozen=True)
class Generator:
    """The writer a file records, and the parameters it was built with (SPEC.md §6)."""

    name: str | None
    version: str | None
    # Every build parameter, by name. A pipeline may record its own here,
    # beside the writer's, and check them when it opens the file.
    params: dict


@dataclass(frozen=True)
class Profile:
    """Which conventions the file's terms and payload follow (SPEC.md §6,
    PROFILES.md): what lets a reader written by someone else answer the
    question the file was built for. Adds meaning; changes nothing about how
    the file is read."""

    # Identifier from the profile registry.
    id: str
    # The profile's parameters, a map.
    params: dict


@dataclass(frozen=True)
class Bound:
    """The Mokuji file a source entry binds a file to (SPEC.md §6.1): its
    digest (§5.9) and its length, both of which a reader holds once it has
    opened it."""

    # `sha2-256:<lowercase hex>`, as `MokujiIndex.digest` gives it.
    digest: str
    # The source's length in bytes.
    length: int


@dataclass(frozen=True)
class Provenance:
    """One artifact an index was derived from, as its metadata records it (SPEC.md §6)."""

    # `<algorithm>:<lowercase hex>`.
    content_hash: str
    # Where it can be obtained.
    uri: str | None
    # When the builder obtained it, RFC 3339.
    retrieved: str | None
    # When its publisher last changed it, RFC 3339 — how current the data is.
    modified: str | None
    # When the source is a Mokuji file this one names the documents of, the
    # file it was built against (SPEC.md §6.1).
    bound: Bound | None = None


@dataclass
class Column:
    """One named column of per-document numbers (SPEC.md §5.8)."""

    name: str
    scale_exponent: int
    values: list


@dataclass
class Completions:
    """The completions section (SPEC.md §5.3.5), keyed by prefix bytes."""

    min_terms: int
    max_span: int
    docs_per_entry: int
    entries: dict


@dataclass(frozen=True)
class LookupResult:
    term: str
    doc: int
    # Bytes when `payload_as="bytes"` was asked.
    payload: str | bytes


@dataclass
class Lookup:
    """What `lookup` found: the query as normalized, and every match."""

    normalized: str
    results: list


@dataclass
class Completion:
    """What `complete` found, and how."""

    normalized: str
    # Whether the completions section answered, at no read before the payload.
    from_table: bool
    docs: list
    payloads: list
    requests_before_payload: int


@dataclass(frozen=True)
class Probed:
    term: str
    doc_freq: int


@dataclass(frozen=True)
class Ranked:
    doc: int
    # None when the index carries no document lengths, so cannot be ranked.
    score: float | None
    # Bytes when `payload_as="bytes"` was asked.
    payload: str | bytes


@dataclass(frozen=True)
class Scored:
    doc: int
    # None when the index carries no document lengths, so cannot be ranked.
    score: float | None


@dataclass
class Ranking:
    """What `rank` found: every document matched, best first, and what
    finding them read."""

    ranked: list
    # The terms whose postings were read, with how many documents each names.
    probed: list
    # Terms present but not read, because `probe` left them out.
    skipped: int


@dataclass
class SearchResult:
    """What `search` found, and what deciding it took."""

    # The terms the query became.
    terms: list
    # The terms whose postings were read, with how many documents each names.
    probed: list
    # Terms present but not read, because `probe` left them out.
    skipped: int
    # Every document matched.
    matched: int
    # The first `limit` of them, best first.
    results: list


@dataclass(frozen=True)
class _Section:
    codec: int
    offset: int
    length: int


class _OffsetChunks:
    """Payload offsets held in chunks (SPEC.md §5.5.1a): what the resident
    chunk index says, and the chunks read so far."""

    def __init__(self, index, block_count, section, payload):
        if len(index) < 16:
            raise MokujiError("payload offset chunk index is too short")
        (self.per_chunk,) = struct.unpack_from("<I", index, 12)
        if self.per_chunk == 0:
            raise MokujiError("payload offset chunks hold no blocks")
        self.block_count = block_count
        self.count = -(-block_count // self.per_chunk)
        if len(index) != 16 + 8 * (self.count + 1):
            raise MokujiError("payload offset chunk index does not match the number of chunks")
        # The chunks fill their section, so a chunk the index places is in it.
        (first,) = struct.unpack_from("<Q", index, 16)
        (end,) = struct.unpack_from("<Q", index, 16 + 8 * self.count)
        if first != section.offset or end != section.offset + section.length:
            raise MokujiError("payload offset chunks do not fill their section")
        # The payload section, which every block a chunk places has to lie in.
        self.payload = (payload.offset, payload.offset + payload.length)
        # For each chunk read, where each of its blocks starts, then where the
        # last ends.
        self.held = {}

    def decode(self, c, data):
        """Chunk `c`, decompressed, as where each of its blocks starts, then
        where the last ends, each checked to lie in the payload section."""
        blocks = min(self.per_chunk, self.block_count - c * self.per_chunk)
        if len(data) < 8:
            raise MokujiError("payload offset chunk is too short")
        (at,) = struct.unpack_from("<Q", data, 0)
        if at < self.payload[0]:
            raise MokujiError("payload block lies outside the payload section")
        starts = [at]
        cursor = _Cursor(data, 8)
        for _ in range(blocks):
            length = cursor.varint()
            if length == 0:
                raise MokujiError("payload block is empty")
            at += length
            if at > self.payload[1]:
                raise MokujiError("payload block lies outside the payload section")
            starts.append(at)
        if cursor.pos != len(data):
            raise MokujiError("trailing bytes in a payload offset chunk")
        # The first chunk begins the payload and the last ends it; the rest
        # are checked against their neighbours as they are held.
        if (c == 0 and starts[0] != self.payload[0]) or (c == self.count - 1 and at != self.payload[1]):
            raise MokujiError("payload offset chunks are not contiguous")
        return starts


# --- sources ----------------------------------------------------------------


class FileSource:
    """A file on disk, read a range at a time.

    Positional reads, so a range costs that range and no more, and two threads
    reading the same file do not move a shared position under each other.
    """

    def __init__(self, path):
        self._file = open(path, "rb")
        self.size = os.fstat(self._file.fileno()).st_size
        self._lock = threading.Lock()

    def read(self, offset, length):
        if hasattr(os, "pread"):
            chunks = []
            while length > 0:
                chunk = os.pread(self._file.fileno(), length, offset)
                if not chunk:
                    break
                chunks.append(chunk)
                offset += len(chunk)
                length -= len(chunk)
            return b"".join(chunks)
        # Windows has no pread; a seek and a read under a lock are the same.
        with self._lock:
            self._file.seek(offset)
            return self._file.read(length)

    def close(self):
        self._file.close()


# Read alike in every language: spaces and tabs around it, one space after
# the unit, ASCII digits.
_CONTENT_RANGE = re.compile(r"bytes ([0-9]+)-([0-9]+)/([0-9]+|\*)", re.ASCII)


class HttpSource:
    """A file served over HTTP, read with Range requests.

    A server that ignores the Range header answers with the whole file, which
    is the one thing this format exists to avoid, so that is an error rather
    than a slow success; except for a small file asked for from its start,
    which a server may answer whole, and which says its length by it. A range
    that starts anywhere but where it was asked to is an error too. The URL is
    taken to name a file that does not change (SPEC.md §3.3): nothing checks
    that two answers came from the same one.
    """

    def __init__(self, url, timeout=30):
        self.url = url
        self.timeout = timeout
        self.size = None

    def read(self, offset, length):
        request = urllib.request.Request(
            self.url,
            headers={
                "Range": f"bytes={offset}-{offset + length - 1}",
                "User-Agent": "mokuji-python",
            },
        )
        with urllib.request.urlopen(request, timeout=self.timeout) as response:
            ignored = MokujiError(
                f"the server ignored the Range header (status {response.status}); "
                "Mokuji needs range requests to be honoured"
            )
            if response.status == 200 and offset == 0:
                # Some servers answer a range that reaches past the end of a
                # small file with the whole of it. The whole body is the file,
                # and says its length; a body longer than was asked is a server
                # that ignored the range, refused before it is read where it
                # says so.
                declared = response.headers.get("Content-Length")
                if declared is not None and declared.isdigit() and int(declared) > length:
                    raise ignored
                data = response.read(length + 1)
                if len(data) > length:
                    raise ignored
                if self.size is None:
                    self.size = len(data)
                return data
            if response.status != 206:
                raise ignored
            # `bytes first-last/total`. A range that starts anywhere but where
            # it was asked to is other bytes, however many there are of them
            # (SPEC.md §8). `bytes 0-99/*` says the length is not known, and
            # is left so.
            content_range = response.headers.get("Content-Range") or ""
            match = _CONTENT_RANGE.fullmatch(content_range.strip(" \t"))
            if match is None or int(match[1]) != offset:
                raise MokujiError(
                    f"the server answered bytes {offset}-{offset + length - 1} with "
                    f"{content_range or 'no Content-Range'}"
                )
            if match[3] != "*" and self.size is None:
                self.size = int(match[3])
            # No more than was asked for, whatever the server sends.
            return response.read(length)


class BytesSource:
    """A file held in memory, read a range at a time as any other source is.

    The bytes are copied when the source is made, so a caller may reuse its
    buffer. Each range is a slice of what is already held, so a query costs no
    I/O; the requests and bytes it would have cost over a network are still
    counted.
    """

    def __init__(self, data):
        self.data = bytes(data)
        self.size = len(self.data)

    def read(self, offset, length):
        return self.data[offset : offset + length]


def _is_url(source):
    return isinstance(source, str) and source.split(":", 1)[0].lower() in ("http", "https")


# --- primitives -------------------------------------------------------------


def _unzigzag(v):
    return v >> 1 if v % 2 == 0 else -((v + 1) >> 1)


def _frequency(stored):
    """A frequency as stored, less one (SPEC.md §5.4.2). One past what 64
    bits hold is refused, as the Rust reader refuses it, rather than given
    as a number no other reader can."""
    if stored >= (1 << 64) - 1:
        raise MokujiError("a frequency overflows 64 bits")
    return stored + 1


def _wrap64(v):
    """An integer wrapped to a signed 64-bit one, as a delta-coded payload's
    sums are (SPEC.md §5.5.3)."""
    return (v + (1 << 63)) % (1 << 64) - (1 << 63)


def _scaled(value, exponent):
    """Writes `value * 10^exponent` in full, keeping the zeros the file claims."""
    if exponent >= 0:
        return str(value) + "0" * exponent
    digits = -exponent
    unit = 10**digits
    sign = "-" if value < 0 else ""
    magnitude = abs(value)
    return f"{sign}{magnitude // unit}.{str(magnitude % unit).zfill(digits)}"


class _Cursor:
    def __init__(self, data, pos=0):
        self.data = data
        self.pos = pos

    def byte(self):
        if self.pos >= len(self.data):
            raise MokujiError("truncated")
        value = self.data[self.pos]
        self.pos += 1
        return value

    def take(self, length):
        if self.pos + length > len(self.data):
            raise MokujiError("truncated")
        out = bytes(self.data[self.pos : self.pos + length])
        self.pos += length
        return out

    def varint(self):
        # SPEC.md §5.3.1: at most ten bytes, and nothing past 64 bits.
        value = 0
        for i in range(10):
            byte = self.byte()
            value |= (byte & 0x7F) << (7 * i)
            if byte & 0x80 == 0:
                if value >> 64:
                    raise MokujiError("varint overflows 64 bits")
                return value
        raise MokujiError("varint longer than ten bytes")

    def key(self, previous):
        """A front-coded key, decoded against the previous one (SPEC.md §5.3.1)."""
        shared = self.varint()
        length = self.varint()
        if shared > len(previous):
            raise MokujiError("shared prefix too long")
        return previous[:shared] + self.take(length)

    def group(self, count):
        """One bit-packed group, least significant bit first. Read at whatever
        width it has, and whatever its padding: those are the writer's rules,
        for a verifier (SPEC.md §5.4.1)."""
        width = self.byte()
        if width > 64:
            raise MokujiError(f"bit width {width} exceeds 64")
        packed = int.from_bytes(self.take((count * width + 7) // 8), "little")
        mask = (1 << width) - 1
        out = []
        for _ in range(count):
            out.append(packed & mask)
            packed >>= width
        return out

    def values(self, count):
        out = []
        while len(out) < count:
            out.extend(self.group(min(128, count - len(out))))
        return out


def _inflate(unit):
    cursor = _Cursor(unit)
    length = cursor.varint()
    if length > MAX_UNIT:
        raise MokujiError(f"a unit declares {length} bytes, more than this reader allocates")
    inflater = zlib.decompressobj(-15)
    try:
        # One byte more than declared, so that a unit that would decompress to
        # more is caught without decompressing all of it.
        out = inflater.decompress(bytes(unit[cursor.pos :]), length + 1)
    except zlib.error as e:
        raise MokujiError(f"a unit does not decompress: {e}") from None
    if len(out) != length or not inflater.eof:
        raise MokujiError("unit does not match its declared length")
    # A unit is its stream and nothing after it (SPEC.md §5.6). zlib stops at
    # the end of the stream and keeps what follows aside, where it would
    # otherwise go unnoticed.
    if inflater.unused_data or inflater.unconsumed_tail:
        raise MokujiError("bytes follow a unit's deflate stream")
    return out


def _check_offsets(data, base, count, what, section):
    """`count` u64 offsets at `base`, filling `data` exactly and strictly
    increasing (SPEC.md §5.3.3, §5.5.1). Checked once, at open, so that every
    block is known to be non-empty before any is asked for."""
    if len(data) != base + count * 8:
        raise MokujiError(f"the {what} section is not as long as its count makes it")
    previous = None
    for (value,) in struct.iter_unpack("<Q", data[base:]):
        if previous is not None and value <= previous:
            raise MokujiError(f"the {what} are not strictly increasing")
        previous = value
    # The first and the last within the section, so that every block is, at
    # open as the other readers check it, and not only once it is looked up.
    first, last = struct.unpack_from("<Q", data, base)[0], struct.unpack_from("<Q", data, len(data) - 8)[0]
    if first < section.offset or last > section.offset + section.length:
        raise MokujiError(f"the {what} place a block outside its section")


def _cbor(data, pos=0, depth=0):
    """One CBOR item (RFC 8949), and the position after it.

    The metadata section is canonical CBOR (SPEC.md §6), and a reader must
    tolerate keys it does not know — so every type is decoded, not only the
    ones the keys this reader uses have. Like the TypeScript reader this does
    not check that the encoding is canonical; that is `mokuji verify`'s job.
    """
    if depth > 64:
        raise MokujiError("metadata is nested too deeply")
    if pos >= len(data):
        raise MokujiError("truncated metadata")
    initial = data[pos]
    major = initial >> 5
    small = initial & 0x1F
    pos += 1

    if major == 7:
        # Simple values and floats carry their value in the argument bytes.
        if small == 20:
            return False, pos
        if small == 21:
            return True, pos
        # null, undefined, and every simple value CBOR leaves unassigned
        # come back as None, so that none of them can pass for an integer.
        if small < 24:
            return None, pos
        if small == 24:
            if pos >= len(data):
                raise MokujiError("truncated metadata")
            # A two-byte form of a value the one-byte form holds is not
            # well-formed (RFC 8949 §3.3).
            if data[pos] < 32:
                raise MokujiError("metadata uses a CBOR simple value in a form it may not take")
            return None, pos + 1
        formats = {25: (">e", 2), 26: (">f", 4), 27: (">d", 8)}
        if small not in formats:
            raise MokujiError("metadata uses an indefinite or reserved length")
        fmt, size = formats[small]
        if pos + size > len(data):
            raise MokujiError("truncated metadata")
        return struct.unpack_from(fmt, data, pos)[0], pos + size

    if small < 24:
        argument = small
    elif small <= 27:
        size = 1 << (small - 24)
        if pos + size > len(data):
            raise MokujiError("truncated metadata")
        argument = int.from_bytes(data[pos : pos + size], "big")
        pos += size
    else:
        raise MokujiError("metadata uses an indefinite or reserved length")

    if major == 0:
        return argument, pos
    if major == 1:
        return -1 - argument, pos
    if major in (2, 3):
        if pos + argument > len(data):
            raise MokujiError("truncated metadata")
        raw = bytes(data[pos : pos + argument])
        return (raw if major == 2 else raw.decode("utf-8", "replace")), pos + argument
    # Every item takes a byte at least, and a map entry two, so a count the
    # bytes left cannot hold is refused before anything is decoded for it.
    if major in (4, 5) and argument * (major - 3) > len(data) - pos:
        raise MokujiError("truncated metadata")
    if major == 4:
        items = []
        for _ in range(argument):
            item, pos = _cbor(data, pos, depth + 1)
            items.append(item)
        return items, pos
    if major == 5:
        mapping = {}
        for _ in range(argument):
            key, pos = _cbor(data, pos, depth + 1)
            value, pos = _cbor(data, pos, depth + 1)
            mapping[key if isinstance(key, (str, int, bytes)) else repr(key)] = value
        return mapping, pos
    # A tag: what it says about the value is not something this reader needs.
    return _cbor(data, pos, depth + 1)


def _decode_completions(data, num_docs):
    """The completions section (SPEC.md §5.3.5), checked as a reader must."""
    cursor = _Cursor(data)
    min_terms = cursor.varint()
    max_span = cursor.varint()
    docs_per_entry = cursor.varint()
    count = cursor.varint()
    if docs_per_entry == 0:
        raise MokujiError("a completion entry lists no documents")
    entries = {}
    previous = b""
    for i in range(count):
        key = cursor.key(previous)
        if not key or (i > 0 and key <= previous):
            raise MokujiError("completion prefixes are empty or out of order")
        previous = key
        n = cursor.varint()
        if n == 0 or n > docs_per_entry:
            raise MokujiError("a completion lists too few or too many")
        docs = []
        # A set beside the list, as the Rust reader keeps one: the list is
        # bounded only by the section's bytes, and searching it for each
        # document would take time quadratic in a forged entry's length.
        seen = set()
        last = 0
        for _ in range(n):
            last += _unzigzag(cursor.varint())
            if last < 0 or last >= num_docs or last in seen:
                raise MokujiError("a completion lists a document outside the index, or twice")
            seen.add(last)
            docs.append(last)
        entries[key] = docs
    if cursor.pos != len(data):
        raise MokujiError("trailing bytes in the completions section")
    return Completions(min_terms, max_span, docs_per_entry, entries)


def _decode_columns(data, num_docs):
    """Named columns of per-document numbers (SPEC.md §5.8)."""
    cursor = _Cursor(data)
    count = cursor.varint()
    headers = []
    for _ in range(count):
        # UTF-8 or refused (SPEC.md §5.8): decoded lossily, two names that
        # differ in their bytes could come out as one string.
        try:
            name = bytes(cursor.take(cursor.varint())).decode("utf-8")
        except UnicodeDecodeError:
            raise MokujiError("an attribute column's name is not UTF-8") from None
        raw = cursor.byte()
        if any(taken == name for taken, _ in headers):
            raise MokujiError("two attribute columns share a name")
        headers.append((name, raw - 256 if raw > 127 else raw))
    columns = {}
    for name, scale_exponent in headers:
        values = [_unzigzag(v) for v in cursor.values(num_docs)]
        columns[name] = Column(name, scale_exponent, values)
    if cursor.pos != len(data):
        raise MokujiError("trailing bytes in the document attributes section")
    return columns


def decode_cbor(data):
    """One CBOR item (RFC 8949), decoded as the metadata section is: maps as
    dicts, arrays as lists, byte strings as bytes, text as str."""
    value, end = _cbor(bytes(data))
    if end != len(data):
        raise MokujiError("trailing bytes after the metadata value")
    return value


def _text(value):
    return value if isinstance(value, str) else None


def _field(value, key):
    return value.get(key) if isinstance(value, dict) else None


def _starts_with(key, prefix):
    return key[: len(prefix)] == prefix


def _bound(entry):
    """A source entry's `digest` and `length` (SPEC.md §6.1), when it has both
    and they are of the types the specification gives them; `bound_to` is
    what refuses one that is malformed."""
    digest = _text(_field(entry, "digest"))
    length = _field(entry, "length")
    if digest is None or not _content_hash_ok(digest) or not _is_uint(length):
        return None
    return Bound(digest, length)


# --- a file -----------------------------------------------------------------


def _check_payload_as(payload_as):
    """Refuses what is neither text nor bytes, before anything is read."""
    if payload_as not in ("text", "bytes"):
        raise ValueError('payload_as is "text" or "bytes"')


def _check_limit(limit, what="limit", every=True):
    """Refuses a negative limit, need or probe before anything is read. A
    limit of zero is asked for nothing, and every query that takes one
    answers it with nothing, at no read. None is every one where `every`,
    and refused where a query has no "every" to give: a completion, which
    would read every document a prefix has."""
    if limit is None:
        if not every:
            raise ValueError(f"{what} is a number, zero or more, not None")
        return
    if limit < 0:
        raise ValueError(f"{what} is zero or more, not {limit}")


class MokujiIndex:
    """One open Mokuji file: its resident set held, everything else read on demand."""

    def __init__(self, source):
        """`source` is a path, an http(s) URL, or anything with
        `read(offset, length)` returning bytes — which is what lets the same
        reader be tested against a file in memory.

        Use `MokujiIndex.open`, which also reads the resident set.
        """
        self._owned = None
        # The whole term blocks section as stored, with its offset, when the
        # dictionary is held rather than fetched.
        self._term_blocks = None
        self._opening = b""
        if _is_url(source):
            self.source = HttpSource(source)
        elif isinstance(source, (str, os.PathLike)):
            self.source = self._owned = FileSource(source)
        else:
            self.source = source
        # Everything a query costs, so a caller can show it rather than claim it.
        self.stats = Stats()
        # Whether neighbouring blocks are read in one request (SPEC.md §4
        # allows it: the count can only fall). On by default; the conformance
        # suite turns it off to check the count the cases state, block by block.
        self.coalesce = True
        # Called with a RequestInfo for every range request, so a caller can
        # show the requests themselves rather than a count of them.
        self.on_request = None

    # The file's length, once the source has said: a path always does, a URL
    # in its first answer, by a Content-Range total or a whole body, and any
    # other source if it has a `size`. None where it never does.
    @property
    def file_length(self):
        size = getattr(self.source, "size", None)
        return size if _is_uint(size) else None

    def close(self):
        """Closes the file, when the index opened it from a path."""
        if self._owned is not None:
            self._owned.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def reset_stats(self):
        self.stats = Stats()

    def read(self, offset, length):
        """`length` bytes at `offset`, counted. Fewer only at the end of the file."""
        if length == 0:
            return b""
        data = self.source.read(offset, length)
        self.stats.requests += 1
        self.stats.bytes += len(data)
        if self.on_request is not None:
            self.on_request(RequestInfo(offset, len(data)))
        return data

    def _read_exact(self, offset, length):
        # Checked before the source is asked, where the file's length is
        # known: a source that allocates what it is asked for before it reads,
        # as `os.pread` does, would otherwise let a length the file states
        # size a buffer (SPEC.md §8).
        size = self.file_length
        if size is not None and offset + length > size:
            raise MokujiError(f"{length} bytes at {offset} lie past the end of the file")
        data = self.read(offset, length)
        if len(data) != length:
            raise MokujiError(f"{length} bytes at {offset} lie past the end of the file")
        return data

    def _unit(self, data, codec):
        if codec == CODEC_RAW:
            return data
        if codec == CODEC_DEFLATE:
            return _inflate(data)
        raise MokujiError(f"codec {codec} is registered but not implemented here")

    def _section(self, section_id):
        section = self.sections.get(section_id)
        if section is None:
            raise MokujiError(f"section {section_id:#06x} is missing")
        return section

    @classmethod
    def open(cls, source, *, resident_dictionary=False, resident_payload_offsets=False, expected_length=None):
        """Opens `source` and reads its resident set, in one request when the
        file is laid out as SPEC.md §5 recommends.

        `resident_dictionary` holds the whole term dictionary as stored, at one
        more read now, or none where the opening read already reached it, and
        its stored size in memory, and makes a term lookup
        cost no read at all: each block is decompressed from what is held
        (SPEC.md §4.2). Which to choose is a deployment question, not one the
        format answers.

        `resident_payload_offsets`, in a file whose payload offsets are in
        chunks (SPEC.md §5.5.1a), reads every chunk now, in one more read, and
        holds them: a query then costs what it would with resident offsets.

        `expected_length` is the file's length as the caller expects it, such
        as a manifest's `length`, for a source that cannot say it before the
        first read, as a URL cannot; one shorter than a header is ignored. The
        opening read is sized to it, as to a known length. Nothing else trusts
        it: offsets are checked against what the source says, and a read that
        comes back short of it is refused unless the source says the file is
        that long.
        """
        index = cls(source)
        try:
            index._open(expected_length)
            if resident_dictionary:
                section = index._section(TERM_BLOCKS)
                if section.length > 0xFFFFFFFF:
                    raise MokujiError("the term dictionary is too large to hold")
                # Taken from what opening read where it lies there, as it
                # does in a file whose dictionary is small, as the other
                # readers take it.
                end = section.offset + section.length
                opening = index._opening
                held = opening[section.offset : end] if end <= len(opening) else None
                index._term_blocks = (section.offset, held if held is not None else index._read_exact(section.offset, section.length))
            index._opening = b""
            if resident_payload_offsets and index._offset_chunks is not None and index._offset_chunks.count:
                index._hold_all_chunks()
        except BaseException:
            index.close()
            raise
        return index

    def _open(self, expected_length=None):
        # One request for the resident set, optimistically. SPEC.md §5
        # recommends a layout that puts all of it at the head of the file for
        # exactly this.
        known = self.file_length
        if known is None and _is_uint(expected_length) and expected_length >= HEADER_LEN:
            known = expected_length
        asked = _open_prefix_length(known)
        prefix = self.read(0, asked)
        # Fewer bytes than asked for is the whole file only where the source
        # says how long the file is, as a size, a Content-Range total or a
        # whole body does, and says this. Otherwise a short read is
        # indistinguishable from a source that stopped early, and a file cut
        # short would open as whole, as the Rust reader refuses to (SPEC.md §8).
        if len(prefix) < asked and self.file_length != len(prefix):
            if self.file_length is None:
                raise MokujiError(
                    f"the source answered {len(prefix)} of the {asked} bytes asked when opening, "
                    "and cannot say how long the file is"
                )
            raise MokujiError(
                f"the source answered {len(prefix)} of the {asked} bytes asked when opening, "
                f"of a file of {self.file_length}"
            )
        if len(prefix) < HEADER_LEN or prefix[:8] not in (MAGIC, MAGIC_V0):
            raise MokujiError("not a Mokuji file")
        if prefix[8] != 0:
            raise MokujiError(f"unsupported major version {prefix[8]}")

        (self.flags, count, self.num_docs, self.sum_doclen, table_offset, table_length) = (
            struct.unpack_from("<HIQQQI", prefix, 10)
        )
        # Without frequencies nothing says where one document's positions end
        # and the next begin (SPEC.md §5.6a).
        if self.flags & FLAG_HAS_POSITIONS and not self.flags & FLAG_HAS_FREQS:
            raise MokujiError("positions are flagged without frequencies")
        if table_length < count * SECTION_ENTRY_LEN:
            raise MokujiError("the section table is shorter than its entries")
        # Before the table is read, so that its stated length sizes nothing
        # (SPEC.md §8).
        if self.file_length is not None and table_offset + table_length > self.file_length:
            raise MokujiError("the section table lies past the end of the file")
        if table_offset + table_length <= len(prefix):
            table = prefix[table_offset : table_offset + table_length]
        else:
            table = self._read_exact(table_offset, table_length)

        self.sections = {}
        previous_id = -1
        for i in range(count):
            section_id, codec, offset, length = struct.unpack_from("<HB5xQQ", table, i * SECTION_ENTRY_LEN)
            if section_id <= previous_id:
                raise MokujiError("the section table is out of order")
            previous_id = section_id
            size = self.file_length
            if size is not None and offset + length > size:
                raise MokujiError(f"section {section_id:#06x} lies past the end of the file")
            self.sections[section_id] = _Section(codec, offset, length)

        for section_id in (TERM_BLOCKS, POSTINGS):
            self._section(section_id)
        # Runs in both are addressed a term at a time and read as they lie
        # (SPEC.md §5.6), so a codec there is a malformed file, not one to
        # decompress. Checked wherever the table has them, since SPEC.md §5.2
        # makes a table that says otherwise malformed for either.
        for section_id in (POSTINGS, POSITIONS):
            section = self.sections.get(section_id)
            if section is not None and section.codec != CODEC_RAW:
                raise MokujiError(f"section {section_id:#06x} is not stored raw")
        wanted = [META, TERM_INDEX, TERM_BLOCK_OFFSETS]
        # Payload offsets are resident, or in chunks with a resident index of
        # them, never both (SPEC.md §5.5.1a).
        chunked = PAYLOAD_OFFSET_INDEX in self.sections
        if self.flags & FLAG_HAS_PAYLOAD:
            self._section(PAYLOAD)
            if chunked and PAYLOAD_OFFSETS in self.sections:
                raise MokujiError("payload offsets are both resident and in chunks")
            if chunked and PAYLOAD_OFFSET_CHUNKS not in self.sections:
                raise MokujiError("payload offset chunk index without the chunks")
            wanted.append(PAYLOAD_OFFSET_INDEX if chunked else PAYLOAD_OFFSETS)
        if self.flags & FLAG_HAS_POSITIONS:
            self._section(POSITIONS)
        # Both are read in bulk before any payload is, which is what makes them
        # worth having as sections of their own (SPEC.md §5.7, §5.8). A reader
        # that fetched them per query would pay for the separation twice.
        # Completions too: whether a prefix has an entry decides what it costs,
        # and has to be known before anything is read for it (SPEC.md §4.1.1).
        for section_id in (COMPLETIONS, DOC_LENGTHS, DOC_ATTRIBUTES):
            if section_id in self.sections:
                wanted.append(section_id)
        # Resident when present, so that a pair of files can be checked
        # without reading anything more (SPEC.md §6.1).
        digest = self.sections.get(DIGEST)
        if digest is not None:
            if digest.codec != CODEC_RAW or digest.length == 0:
                raise MokujiError("the digest section is empty or not stored raw")
            wanted.append(DIGEST)

        # The recommended layout puts everything resident at the head of the
        # file, so when the opening prefix does not reach far enough the remedy
        # is one wider read rather than one read per section.
        span_end = max(self._section(i).offset + self._section(i).length for i in wanted)
        span = prefix
        if span_end > len(prefix):
            # Only the part not already in hand. Re-reading the prefix would
            # double the bytes for no reason.
            span = prefix + self._read_exact(len(prefix), span_end - len(prefix))
        # Kept until open is done, for what it holds of anything held whole.
        self._opening = span

        def resident(section_id):
            section = self._section(section_id)
            return self._unit(span[section.offset : section.offset + section.length], section.codec)

        self.meta = decode_cbor(resident(META))
        # Required (SPEC.md §6), as the Rust reader requires it: read as
        # `identity`, a file of normalized terms would be searched as typed
        # and miss them without saying why. An empty id names none, and is
        # refused as a missing one is.
        self.tokenizer_id = _text(_field(_field(self.meta, "tokenizer"), "id"))
        if not self.tokenizer_id:
            raise MokujiError("metadata tokenizer has no id")
        tokenizer_params = _field(_field(self.meta, "tokenizer"), "params")
        # The tokenizer's parameters, and the application's own additions
        # (SPEC.md §6). A file of geohash coverings built before the profile
        # registry says in `attrs` how it was built.
        self.tokenizer_params = tokenizer_params if isinstance(tokenizer_params, dict) else {}
        attrs = _field(self.meta, "attrs")
        self.attrs = attrs if isinstance(attrs, dict) else None
        # The profile the file follows, or None. SPEC.md §6 makes its shape the
        # format's, so one without an id or a params map, or a null, is a
        # malformed file; only which profiles there are is the registry's, and
        # an unknown one is read past.
        profile = _field(self.meta, "profile")
        self.profile = None
        if isinstance(self.meta, dict) and "profile" in self.meta:
            profile_id = _text(_field(profile, "id"))
            if profile_id is None:
                raise MokujiError("metadata profile has no id")
            profile_params = _field(profile, "params")
            if not isinstance(profile_params, dict):
                raise MokujiError("metadata profile has no params map")
            self.profile = Profile(profile_id, profile_params)
        generation = _field(self.meta, "generation")
        self.generation = (
            generation if isinstance(generation, int) and not isinstance(generation, bool) and generation >= 0 else 0
        )
        # The index's license and the credit its results carry (SPEC.md §6). A
        # caller that shows results owes the credit, so it is kept at hand.
        self.license = _text(_field(self.meta, "license"))
        self.attribution = _text(_field(self.meta, "attribution"))
        generator = _field(self.meta, "generator")
        params = _field(generator, "params")
        self.generator = Generator(
            name=_text(_field(generator, "name")),
            version=_text(_field(generator, "version")),
            params={k: v for k, v in params.items() if isinstance(k, str)} if isinstance(params, dict) else {},
        )
        sources = _field(self.meta, "source")
        self.sources = [
            Provenance(
                content_hash=_text(_field(entry, "content_hash")) or "",
                uri=_text(_field(entry, "uri")),
                retrieved=_text(_field(entry, "retrieved")),
                modified=_text(_field(entry, "modified")),
                bound=_bound(entry),
            )
            for entry in (sources if isinstance(sources, list) else [])
        ]
        # The file's digest (SPEC.md §5.9), or None for a file written before
        # files had one, or with an algorithm this reader does not know: that
        # is no digest to it, and does not make the file unreadable.
        self.digest = None
        if DIGEST in self.sections:
            held = resident(DIGEST)
            if held[0] == DIGEST_SHA2_256:
                if len(held) != DIGEST_LEN:
                    raise MokujiError("a SHA-256 digest section is not 33 bytes")
                self.digest = "sha2-256:" + held[1:].hex()
        self._normalize = TOKENIZERS.get(self.tokenizer_id)
        if self._normalize is None:
            # Readable, just not reachable by an unnormalized query. Saying so
            # beats returning nothing and looking broken.
            warnings.warn(f"unknown tokenizer '{self.tokenizer_id}'; queries used as typed")
            self._normalize = lambda q: q

        self.doc_lengths = None
        if DOC_LENGTHS in self.sections:
            cursor = _Cursor(resident(DOC_LENGTHS))
            self.doc_lengths = cursor.values(self.num_docs)
            # Exactly num_docs values and nothing after them (SPEC.md §5.7).
            if cursor.pos != len(cursor.data):
                raise MokujiError("trailing bytes in the document lengths section")
        self.columns = (
            _decode_columns(resident(DOC_ATTRIBUTES), self.num_docs) if DOC_ATTRIBUTES in self.sections else {}
        )
        self.completions = (
            _decode_completions(resident(COMPLETIONS), self.num_docs) if COMPLETIONS in self.sections else None
        )

        self.term_index = resident(TERM_INDEX)
        self.term_block_offsets = resident(TERM_BLOCK_OFFSETS)
        # The payload offsets section, or in a file that holds them in chunks,
        # the chunk index: the two begin alike (SPEC.md §5.5.1a).
        self.payload_offsets = None
        self._offset_chunks = None
        if self.flags & FLAG_HAS_PAYLOAD:
            self.payload_offsets = resident(PAYLOAD_OFFSET_INDEX if chunked else PAYLOAD_OFFSETS)

        # Boundary keys, decoded once. They are what lets a prefix scan know
        # whether the next block can extend the range without fetching it.
        cursor = _Cursor(self.term_index)
        self.block_count = struct.unpack("<I", cursor.take(4))[0]
        self.boundaries = []
        previous = b""
        for i in range(self.block_count):
            key = cursor.key(previous)
            # SPEC.md §5.3.2: the search below would otherwise silently return
            # the wrong block.
            if i > 0 and key <= previous:
                raise MokujiError("the term index is not strictly increasing")
            self.boundaries.append(key)
            previous = key
        _check_offsets(self.term_block_offsets, 0, self.block_count + 1, "term block offsets", self._section(TERM_BLOCKS))

        if self.payload_offsets is not None:
            header = self.payload_offsets
            if len(header) < 12:
                raise MokujiError("the payload offsets section is truncated")
            self._payload_codec = header[0]
            self._values_per_doc = header[1]
            # A signed byte: the stored integers stand for value * 10^exponent.
            self._scale_exponent = header[2] - 256 if header[2] > 127 else header[2]
            self._docs_per_block, self._payload_blocks = struct.unpack_from("<II", header, 4)
            if self._docs_per_block == 0:
                raise MokujiError("payload blocks hold no documents")
            if chunked:
                self._offset_chunks = _OffsetChunks(
                    header, self._payload_blocks, self._section(PAYLOAD_OFFSET_CHUNKS), self._section(PAYLOAD)
                )
            else:
                _check_offsets(header, 12, self._payload_blocks + 1, "payload offsets", self._section(PAYLOAD))

    def normalize(self, text):
        """What a query goes through before it is looked up as a prefix."""
        return self._normalize(text)

    def bound_to(self, source):
        """Whether this file may be read together with `source`, an open
        `MokujiIndex`, as the file it was built against (SPEC.md §6.1):
        whether one of its source entries states `source`'s digest, and its
        length where `source.file_length` is known, as SPEC.md §6.1 asks: a
        source that cannot say its length, a file object without a `size`
        longer than the opening read, is compared by its digest alone. A file
        bound to nothing is bound to no file, and no file is bound to one
        without a digest.

        Both are held once the files are open, so this costs no read. Raises
        MokujiError for a source entry that is not a map, or whose `digest` is
        not a content hash or comes without a `length`, as the Rust crate does.
        """
        if source.digest is None:
            return False
        sources = _field(self.meta, "source")
        bounds = []
        for entry in sources if isinstance(sources, list) else []:
            # Every source entry is a map (SPEC.md §6); one that is not is a
            # malformed entry, which makes the answer an error (SPEC.md §6.1).
            if not isinstance(entry, dict):
                raise MokujiError("a metadata source is not a map")
            if "digest" not in entry:
                continue
            digest = entry["digest"]
            if not isinstance(digest, str):
                raise MokujiError("a metadata source's digest is not text")
            if not _content_hash_ok(digest):
                raise MokujiError("a metadata source's digest is not <algorithm>:<hex>")
            if not _is_uint(entry.get("length")):
                raise MokujiError("a metadata source with a digest has no length")
            bounds.append(Bound(digest, entry["length"]))
        length = source.file_length
        return any(b.digest == source.digest and (length is None or b.length == length) for b in bounds)

    # --- blocks -------------------------------------------------------------

    def _offset_pair(self, table, base, i, section_id):
        """Where block `i` of a block-addressed section is: (offset, length)."""
        start, end = struct.unpack_from("<QQ", table, base + i * 8)
        section = self._section(section_id)
        if not section.offset <= start < end <= section.offset + section.length:
            raise MokujiError(f"block {i} lies outside its section")
        return start, end - start

    def _term_block_location(self, ordinal):
        return self._offset_pair(self.term_block_offsets, 0, ordinal, TERM_BLOCKS)

    def _payload_block_location(self, ordinal):
        """Where a payload block is. In a file with chunked offsets, its chunk
        has to be held already (`_hold_chunks`)."""
        if ordinal >= self._payload_blocks:
            raise MokujiError("a document lies past the last payload block")
        chunks = self._offset_chunks
        if chunks is None:
            return self._offset_pair(self.payload_offsets, 12, ordinal, PAYLOAD)
        c, i = divmod(ordinal, chunks.per_chunk)
        starts = chunks.held[c]
        return starts[i], starts[i + 1] - starts[i]

    def _hold_chunks(self, ordinals):
        """Reads the chunks of payload offsets that place these blocks and are
        not held yet, and holds them for as long as the index is open (SPEC.md
        §5.5.1a): a request for each run of neighbouring chunks, as for any
        block-addressed section. Nothing to do when the offsets are resident."""
        chunks = self._offset_chunks
        if chunks is None:
            return
        wanted = set()
        for ordinal in ordinals:
            # Checked here, before a chunk is looked for: a block past the last
            # can still fall within the last chunk's span of ordinals.
            if ordinal >= self._payload_blocks:
                raise MokujiError("a document lies past the last payload block")
            c = ordinal // chunks.per_chunk
            if c not in chunks.held:
                wanted.add(c)
        if not wanted:
            return
        raw = self._block_runs(wanted, lambda c: self._offset_pair(self.payload_offsets, 16, c, PAYLOAD_OFFSET_CHUNKS))
        codec = self._section(PAYLOAD_OFFSET_CHUNKS).codec
        for c, data in raw.items():
            starts = chunks.decode(c, self._unit(data, codec))
            # The blocks run on from one chunk to the next (SPEC.md §5.5.1a),
            # which reading neighbouring blocks in one request relies on:
            # checked against each neighbour held.
            before = chunks.held.get(c - 1)
            after = chunks.held.get(c + 1)
            if (before is not None and before[-1] != starts[0]) or (after is not None and after[0] != starts[-1]):
                raise MokujiError("payload offset chunks are not contiguous")
            chunks.held[c] = starts

    def _hold_all_chunks(self):
        """Reads the whole chunks section in one request and holds every
        chunk, each beginning where the one before it ends (SPEC.md §5.5.1a);
        `decode` checks the first and the last against the payload."""
        chunks = self._offset_chunks
        section = self._section(PAYLOAD_OFFSET_CHUNKS)
        if section.length > 0xFFFFFFFF:
            raise MokujiError("the payload offset chunks are too large to hold")
        data = self._read_exact(section.offset, section.length)
        end = None
        for c in range(chunks.count):
            start, length = self._offset_pair(self.payload_offsets, 16, c, PAYLOAD_OFFSET_CHUNKS)
            at = start - section.offset
            starts = chunks.decode(c, self._unit(data[at : at + length], section.codec))
            if end is not None and starts[0] != end:
                raise MokujiError("payload offset chunks are not contiguous")
            end = starts[-1]
            chunks.held[c] = starts

    def _block_runs(self, ordinals, locate):
        """Blocks of one section by ordinal, a request for each run of neighbours.

        Blocks are laid end to end, so ordinals that follow one another are one
        contiguous range of the file, and reading them as one costs a single
        request where reading them apart costs one each. Returns each block as
        stored, before its codec is undone.
        """
        runs = []
        for ordinal in sorted(set(ordinals)):
            if runs and self.coalesce and runs[-1][-1] == ordinal - 1:
                runs[-1].append(ordinal)
            else:
                runs.append([ordinal])
        out = {}
        for run in runs:
            start, _ = locate(run[0])
            last_offset, last_length = locate(run[-1])
            # A run is one range only if its blocks follow one another in the
            # file; otherwise a slice below would wrap round or come up short.
            if last_offset + last_length < start:
                raise MokujiError("blocks are not laid out in order")
            data = self._read_exact(start, last_offset + last_length - start)
            for ordinal in run:
                offset, length = locate(ordinal)
                if length < 0 or offset < start or offset + length > start + len(data):
                    raise MokujiError("blocks are not laid out in order")
                out[ordinal] = data[offset - start : offset - start + length]
        return out

    def _held_term_block(self, ordinal):
        start, held = self._term_blocks
        offset, length = self._term_block_location(ordinal)
        return held[offset - start : offset - start + length]

    def term_blocks(self, ordinals):
        """Several dictionary blocks, decoded, a request for each run of neighbours."""
        if self._term_blocks is not None:
            raw = {ordinal: self._held_term_block(ordinal) for ordinal in set(ordinals)}
        else:
            raw = self._block_runs(ordinals, self._term_block_location)
        return {ordinal: self._decode_term_block(data) for ordinal, data in raw.items()}

    def term_block(self, ordinal):
        if self._term_blocks is not None:
            return self._decode_term_block(self._held_term_block(ordinal))
        offset, length = self._term_block_location(ordinal)
        return self._decode_term_block(self._read_exact(offset, length))

    def _decode_term_block(self, raw):
        block = self._unit(raw, self._section(TERM_BLOCKS).codec)
        cursor = _Cursor(block)
        entry_count = cursor.varint()
        first_term_id = cursor.varint()
        has_positions = bool(self.flags & FLAG_HAS_POSITIONS)
        has_freqs = bool(self.flags & FLAG_HAS_FREQS)
        entries = []
        key = b""
        postings_offset = None
        positions_offset = None
        # One more than the last document an implied or inline entry named:
        # what an inline entry's first document is written against (SPEC.md
        # §5.3.4).
        expected = first_term_id
        for i in range(entry_count):
            previous = key
            key = cursor.key(key)
            # A lookup stops at the first term past the one it wants, so a
            # block out of order would hide the terms after it (SPEC.md
            # §5.3.4), as the other readers refuse it.
            if i > 0 and key <= previous:
                raise MokujiError("terms within a block are not strictly increasing")
            term_id = first_term_id + i
            doc_freq = cursor.varint()
            delta = cursor.varint()
            postings_offset = delta if postings_offset is None else postings_offset + delta
            stored = cursor.varint()
            entry = TermEntry(
                term=key,
                term_id=term_id,
                doc_freq=doc_freq,
                postings_offset=postings_offset,
                postings_length=0 if stored == INLINE else stored,
            )
            if stored == IMPLIED:
                expected = term_id + 1
            elif stored == INLINE:
                if doc_freq == 0:
                    raise MokujiError("inline postings name no document")
                docs = [expected + _unzigzag(cursor.varint())]
                for _ in range(1, doc_freq):
                    docs.append(docs[-1] + cursor.varint() + 1)
                if docs[0] < 0 or docs[-1] >= self.num_docs:
                    raise MokujiError("inline postings name a missing document")
                freqs = [_frequency(cursor.varint()) for _ in docs] if has_freqs else [1] * len(docs)
                entry.inline = Postings(docs, freqs)
                expected = docs[-1] + 1
            if has_positions:
                # Two further varints an entry carries only when the file has
                # positions, which is why the flag is read before any entry is.
                gap = cursor.varint()
                positions_offset = gap if positions_offset is None else positions_offset + gap
                entry.positions_offset = positions_offset
                entry.positions_length = cursor.varint()
            entries.append(entry)
        return entries

    # --- the resident set ---------------------------------------------------

    def column(self, name):
        """One named column of per-document numbers, or None.

        Resident, so this costs no read: the point of the section is that a
        scorer can weigh many documents before deciding which payloads are
        worth fetching.
        """
        return self.columns.get(name)

    def block_for(self, term):
        """The dictionary block a term would be in, from the resident index alone.

        Block 0 for a term before every block, as the TypeScript reader
        answers; `exact` knows such a term is absent without reading it.
        """
        return max(bisect.bisect_right(self.boundaries, term) - 1, 0)

    def _before_every_block(self, term):
        # SPEC.md §5.3.2: if a term precedes the first boundary key, it is
        # absent, and the resident index has said so already.
        return self.block_count == 0 or term < self.boundaries[0]

    # --- terms --------------------------------------------------------------

    def positions(self, entry, postings):
        """Where a term occurs in each document its postings name.

        One read, and only for a caller that asks. The run is decoded from the
        front and the frequencies say how many values belong to each document,
        so the postings have to be in hand first.
        """
        if not self.flags & FLAG_HAS_POSITIONS or not entry.positions_length:
            return []
        section = self._section(POSITIONS)
        offset = entry.positions_offset or 0
        if not section.offset <= offset <= offset + entry.positions_length <= section.offset + section.length:
            raise MokujiError("a positions run lies outside its section")
        cursor = _Cursor(self._read_exact(offset, entry.positions_length))
        out = []
        for freq in postings.freqs:
            places = []
            for value in cursor.values(freq):
                # The first is a position; the rest are gaps less one, so that
                # adjacent occurrences pack to nothing.
                places.append(value if not places else places[-1] + value + 1)
            out.append(places)
        if cursor.pos != len(cursor.data):
            raise MokujiError("trailing bytes in positions run")
        return out

    def exact(self, term_text):
        """One term, exactly, or None.

        A prefix scan would answer this, and would cost more: `xn76ur` is a
        prefix of every cell inside it, so completing it fetches postings for
        all of them when the caller wanted one. At most one block is read.
        """
        term = term_text.encode()
        if self._before_every_block(term):
            return None
        for entry in self.term_block(self.block_for(term)):
            if entry.term == term:
                return entry
            if entry.term > term:
                break
        return None

    def exact_many(self, term_texts):
        """Several terms at once, each exactly, in one read per dictionary block.

        Cells one geohash precision apart are neighbours in the dictionary, so
        the lookups a point needs usually land in the same block. Asking for
        them together is the difference between reading it once and reading it
        twice.
        """
        wanted = []
        for text in term_texts:
            term = text.encode()
            block = None if self._before_every_block(term) else self.block_for(term)
            wanted.append((term, block))
        blocks = self.term_blocks(block for _, block in wanted if block is not None)
        out = []
        for term, block in wanted:
            found = None
            for entry in blocks.get(block, []):
                if entry.term == term:
                    found = entry
                    break
                if entry.term > term:
                    break
            out.append(found)
        return out

    def _nothing_begins_with(self, prefix):
        # The first boundary key is the smallest term. When it sorts after the
        # prefix without beginning with it, every term does, and none can begin
        # with it either.
        if self.block_count == 0:
            return True
        first = self.boundaries[0]
        return prefix < first and not _starts_with(first, prefix)

    def prefix(self, prefix_text, limit=20):
        """Terms beginning with `prefix_text`, at most `limit` of them (None: all).
        A limit of zero is asked for nothing, and reads nothing."""
        _check_limit(limit)
        if limit == 0:
            return []
        prefix = prefix_text.encode()
        if self._nothing_begins_with(prefix):
            return []
        start = self.block_for(prefix)
        found = []
        for ordinal in range(start, self.block_count):
            # Whether the range continues is answerable from the resident index
            # alone, so only the first block is fetched on faith.
            if ordinal > start and not _starts_with(self.boundaries[ordinal], prefix):
                break
            done = False
            for entry in self.term_block(ordinal):
                if _starts_with(entry.term, prefix):
                    found.append(entry)
                    if len(found) == limit:
                        return found
                elif entry.term > prefix and found:
                    done = True
                    break
            if done:
                break
        return found

    def prefix_many(self, prefix_texts):
        """Terms beginning with each of several prefixes, every one of them.

        Which blocks each prefix spans is answerable from the resident index,
        so all of them are known before any is read, and they are fetched
        together: a request for each run of neighbouring blocks, however many
        prefixes fall in it. This is what a query over an area needs — the
        cells covering it are many short prefixes, mostly in blocks next to one
        another — and what `prefix`, which walks one prefix a block at a time,
        would make a request per block per prefix.
        """
        prefixes = [text.encode() for text in prefix_texts]
        spans = []
        for prefix in prefixes:
            if self._nothing_begins_with(prefix):
                spans.append(None)
                continue
            start = end = self.block_for(prefix)
            while end + 1 < self.block_count and _starts_with(self.boundaries[end + 1], prefix):
                end += 1
            spans.append((start, end))
        ordinals = [i for span in spans if span for i in range(span[0], span[1] + 1)]
        blocks = self.term_blocks(ordinals)
        out = []
        for prefix, span in zip(prefixes, spans):
            found = []
            if span:
                for i in range(span[0], span[1] + 1):
                    found.extend(e for e in blocks[i] if _starts_with(e.term, prefix))
            out.append(found)
        return out

    def range(self, low_text, high_text, limit=None):
        """Terms from `low_text` to `high_text`, both inclusive, at most `limit`
        of them (None: all). A limit of zero is asked for nothing, and reads
        nothing; a negative one is refused with ValueError.

        The same walk as `prefix`, with a different test for where it stops:
        the dictionary is sorted, so a range of keys is a run of neighbouring
        entries, and whether the run continues past a block is answerable from
        the resident index alone.
        """
        _check_limit(limit)
        if limit == 0:
            return []
        low = low_text.encode()
        high = high_text.encode()
        if self.block_count == 0 or high < self.boundaries[0]:
            return []
        start = self.block_for(low)
        found = []
        for ordinal in range(start, self.block_count):
            if ordinal > start and self.boundaries[ordinal] > high:
                break
            for entry in self.term_block(ordinal):
                if entry.term > high:
                    return found
                if entry.term >= low:
                    found.append(entry)
                    if len(found) == limit:
                        return found
        return found

    # --- postings and payload -----------------------------------------------

    def implied(self, entry):
        """The postings a dictionary entry states itself (SPEC.md §5.3.4):
        inline, or implied — the term names one document, whose ID is the
        term's own, once."""
        if entry.inline is not None:
            return entry.inline
        if entry.doc_freq != 1:
            raise MokujiError("implied postings need a doc_freq of 1")
        if entry.term_id >= self.num_docs:
            raise MokujiError("implied postings name a missing document")
        return Postings([entry.term_id], [1])

    def postings_span(self, entries):
        """Postings for a contiguous range of entries, in one request — or none."""
        entries = list(entries)
        if not entries:
            return []
        # Entries whose postings are implied or inline contribute no bytes, so
        # an index of a dictionary spends no request here at all.
        stored = [e for e in entries if e.postings_length > 0]
        start = 0
        span = b""
        if stored:
            start = stored[0].postings_offset
            end = stored[-1].postings_offset + stored[-1].postings_length
            section = self._section(POSTINGS)
            if not section.offset <= start <= end <= section.offset + section.length:
                raise MokujiError("a postings run lies outside its section")
            span = self._read_exact(start, end - start)

        has_freqs = bool(self.flags & FLAG_HAS_FREQS)
        out = []
        for entry in entries:
            if entry.postings_length == 0:
                out.append(self.implied(entry))
                continue
            at = entry.postings_offset - start
            if at < 0 or at + entry.postings_length > len(span):
                raise MokujiError("postings runs are not in term order")
            cursor = _Cursor(span[at : at + entry.postings_length])
            if cursor.byte() != 0:
                raise MokujiError("unsupported postings codec")
            count = cursor.varint()
            # The dictionary and the postings are separate sections, and
            # nothing but this ties them together.
            if count != entry.doc_freq:
                raise MokujiError("doc_freq and the postings run disagree")
            docs = []
            # The first value is a document ID; the rest are gaps less one.
            for value in cursor.values(count):
                docs.append(value if not docs else docs[-1] + value + 1)
            if docs and docs[-1] >= self.num_docs:
                raise MokujiError("a postings run names a missing document")
            freqs = [_frequency(f) for f in cursor.values(count)] if has_freqs else [1] * count
            if cursor.pos != len(cursor.data):
                raise MokujiError("trailing bytes in a postings run")
            out.append(Postings(docs, freqs))
        return out

    def payload_span(self, docs):
        """Payload for documents, as text: opaque bytes decoded, or integers
        written out against the scale the file declares."""
        docs = list(docs)
        if self.payload_offsets is None:
            return ["" for _ in docs]
        return self._payloads(docs, as_bytes=False)

    def payload_bytes(self, docs):
        """Payload for documents as the bytes stored, for a file whose payload
        is opaque (SPEC.md §5.5.2): what `payload_span` would decode as text,
        which binary payload is not. Empty when the file has no payload;
        refused when its payload is integers."""
        docs = list(docs)
        if self.payload_offsets is None:
            return [b"" for _ in docs]
        if self._payload_codec != PAYLOAD_OPAQUE:
            raise MokujiError("the payload is not opaque bytes")
        return self._payloads(docs, as_bytes=True)

    def application_section(self, section_id):
        """An application-defined section (SPEC.md §5.2), as `add_section`
        wrote it: its bytes, decompressed if its codec says so, in one read,
        which `stats` counts, and no read for an empty section; None when the
        file has none by that identifier. What the bytes mean is the
        application's, or a profile's, to say.
        Refused for an identifier below 0x8000, which this specification
        reserves."""
        if isinstance(section_id, bool) or not isinstance(section_id, int) or not APPLICATION_MIN <= section_id <= 0xFFFF:
            shown = f"{section_id:#06x}" if isinstance(section_id, int) and not isinstance(section_id, bool) and section_id >= 0 else repr(section_id)
            raise MokujiError(f"section {shown} is not an application's: they are 0x8000 to 0xffff")
        section = self.sections.get(section_id)
        if section is None:
            return None
        # Refused before the read, as every reader refuses it, so that a codec
        # this reader cannot decode costs nothing; and no read for no bytes.
        if section.codec not in (CODEC_RAW, CODEC_DEFLATE):
            self._unit(b"", section.codec)
        if section.length == 0:
            return b""
        return bytes(self._unit(self._read_exact(section.offset, section.length), section.codec))

    def _payloads_as(self, docs, payload_as):
        """`payload_span`, or `payload_bytes` when `payload_as` is "bytes"."""
        return self.payload_bytes(docs) if payload_as == "bytes" else self.payload_span(docs)

    def _payloads(self, docs, as_bytes):
        per_block = self._docs_per_block
        ordinals = {doc // per_block for doc in docs}
        # Where every block lies, read at once before any block is: in a file
        # with chunked offsets, a read for each chunk not yet held (SPEC.md §4).
        self._hold_chunks(ordinals)
        # Every block the documents fall in, read once each. Neighbouring
        # blocks are one range of the file and read as one.
        raw = self._block_runs(ordinals, self._payload_block_location)
        codec = self._section(PAYLOAD).codec
        blocks = {ordinal: self._unit(data, codec) for ordinal, data in raw.items()}

        # Each block is decoded once, as far as the last entry asked of it.
        # Decoding it again for every document would cost the square of the
        # block's size when a query asks for all of it, as a vector search
        # asks for a whole cluster.
        deepest = {}
        for doc in docs:
            ordinal, index = divmod(doc, per_block)
            deepest[ordinal] = max(deepest.get(ordinal, 0), index)
        decoded = {ordinal: self._payload_entries(blocks[ordinal], last, as_bytes) for ordinal, last in deepest.items()}
        return [decoded[doc // per_block][doc % per_block] for doc in docs]

    def _payload_entries(self, block, last, as_bytes=False):
        """A payload block's entries, as text, or as bytes if `as_bytes`, from the
        first to `last`."""
        cursor = _Cursor(block)
        count = cursor.varint()
        # The count is checked against the deepest entry asked of the block,
        # so a block that is both too short and of an unknown codec is refused
        # for being short: refused either way, with another message.
        if last >= count:
            raise MokujiError("payload block is shorter than expected")
        out = []
        if self._payload_codec == PAYLOAD_OPAQUE:
            for _ in range(last + 1):
                value = cursor.take(cursor.varint())
                out.append(value if as_bytes else value.decode("utf-8", "replace"))
        elif self._payload_codec == PAYLOAD_DELTA_INTS:
            # Every entry up to the wanted one has to be decoded, because
            # each is a difference from the one before it.
            values = [0] * self._values_per_doc
            for _ in range(last + 1):
                for i in range(self._values_per_doc):
                    # Wrapped at 64 bits, as the writer wrapped the difference
                    # that made it (SPEC.md §5.5.3), so that every reader
                    # gives the value written.
                    values[i] = _wrap64(values[i] + _unzigzag(cursor.varint()))
                out.append(",".join(_scaled(v, self._scale_exponent) for v in values))
        else:
            raise MokujiError(f"payload codec {self._payload_codec} is not implemented here")
        return out

    # --- queries ------------------------------------------------------------

    def search(
        self,
        query,
        *,
        limit=10,
        any=False,
        probe=None,
        length_norm=0.75,
        boost=None,
        filter=None,
        phrase=False,
        payload_as="text",
    ):
        """Documents ranked by BM25 over the terms the query becomes.

        The same ranking as `mokuji search` and the TypeScript reader:
        Robertson–Spärck Jones idf, `k1` of 1.2, `b` from `length_norm`, a
        union scored over the terms a document actually has, and ties broken by
        document ID. Without document lengths the order is by document ID and
        the scores are None.

        `limit` is how many results come with their payload. Zero is asked for
        nothing: what the options refuse is still refused, and otherwise
        nothing is read, so `matched` is zero too; `rank` is the half that
        counts the matches without payload. A negative limit is refused with
        ValueError.

        `any` takes the union of the terms rather than their intersection: what
        an n-gram query wants, since a misspelling shares every gram but two.
        `probe` fetches postings for only that many of the terms, the rarest,
        which the dictionary says without reading any postings; only with
        `any`, unless it is at least the number of terms, since an
        intersection needs every term and one that read only some would return
        documents lacking the rest, so fewer is refused with MokujiError.
        `boost` names an attribute column added to each score as
        `ln(1 + value)`, a static prior; a file without document lengths has
        no scores to add it to, so a boost there is refused. `filter` keeps
        only the documents it returns true for, by document ID, before they are
        ranked and before any payload is read, so that discarding a document
        costs no payload; `matched` counts what it kept. `phrase` keeps only the documents where the terms read occur at
        consecutive positions, in the order they were typed; the file must
        carry positions. `payload_as="bytes"` gives each payload as the bytes
        stored, as `payload_bytes` does, at the same reads as text.

        One request per run of dictionary blocks the terms fall in, then one
        per term whose postings are stored as a run, then, for a phrase, one
        per term for its positions, then the payload of the first `limit`.
        """
        _check_payload_as(payload_as)
        _check_limit(limit)
        split = SPLITTERS.get(self.tokenizer_id, lambda q: [q])
        terms = split(query)
        if limit == 0:
            self._refuse(terms, any=any, probe=probe, boost=boost, phrase=phrase)
            return SearchResult(terms=terms, probed=[], skipped=0, matched=0, results=[])
        ranking = self.rank(
            terms, any=any, probe=probe, length_norm=length_norm, boost=boost, filter=filter, phrase=phrase
        )
        shown = ranking.ranked[:limit]
        wanted = sorted(r.doc for r in shown)
        by_doc = dict(zip(wanted, self._payloads_as(wanted, payload_as)))
        return SearchResult(
            terms=terms,
            probed=ranking.probed,
            skipped=ranking.skipped,
            matched=len(ranking.ranked),
            results=[Ranked(r.doc, r.score, by_doc[r.doc]) for r in shown],
        )

    def rank(
        self, terms, *, any=False, probe=None, length_norm=0.75, boost=None, filter=None, phrase=False, limit=None
    ):
        """Every document `terms` match, best first, and what finding them read:
        the half of `search` before any payload. `terms` are already split by
        the file's tokenizer; the options are `search`'s, and `limit`, which
        only decides how many payloads `search` reads, is ignored.
        """
        column = self._refuse(terms, any=any, probe=probe, boost=boost, phrase=phrase)
        if not terms:
            return Ranking([], [], 0)

        # Each with its place in the query, which a phrase is tested against:
        # probing reorders the terms, and the order typed is what a phrase is.
        present = []
        for at, (term, entry) in enumerate(zip(terms, self.exact_many(terms))):
            if entry is not None:
                present.append((at, term, entry))
            elif not any:
                # A term nobody wrote down cannot be in an intersection.
                return Ranking([], [], 0)
        if not present:
            return Ranking([], [], 0)

        # Rarest first: a term matching few documents says the most about which
        # ones, and costs the least to say it. Stable, as the CLI's sort is.
        skipped = 0
        if probe is not None:
            present.sort(key=lambda p: p[2].doc_freq)
            skipped = max(0, len(present) - probe)
            present = present[:probe]
        probed = [Probed(term, entry.doc_freq) for _, term, entry in present]
        if not present:
            # Every term was left out, so there is nothing to match against.
            return Ranking([], probed, skipped)
        runs = [self.postings_span([entry])[0] for _, _, entry in present]

        if any:
            matched = sorted({doc for run in runs for doc in run.docs})
        else:
            rest = [set(run.docs) for run in runs[1:]]
            matched = [doc for doc in runs[0].docs if all(doc in s for s in rest)]
        if filter is not None:
            matched = [doc for doc in matched if filter(doc)]
        if phrase and matched:
            matched = self._phrase(present, runs, matched)

        if self.doc_lengths is None:
            return Ranking([Scored(doc, None) for doc in matched], probed, skipped)
        n = self.num_docs
        avgdl = max(1 if n == 0 else self.sum_doclen / n, 1)
        k1 = 1.2
        b = length_norm
        at = [dict(zip(run.docs, run.freqs)) for run in runs]
        ranked = []
        for doc in matched:
            dl = self.doc_lengths[doc] if doc < len(self.doc_lengths) else 0
            score = 0
            # The same operations in the same order as the TypeScript reader
            # and the CLI. `math.log` is the platform's, as Rust's `ln` is;
            # V8's differs from it in the last place for about one argument in
            # seventy, which moves an order only between scores that close.
            for (_, _, entry), freqs in zip(present, at):
                tf = freqs.get(doc)
                if tf is None:
                    continue
                df = entry.doc_freq
                idf = math.log((n - df + 0.5) / (df + 0.5) + 1)
                score += (idf * (tf * (k1 + 1))) / (tf + k1 * (1 - b + (b * dl) / avgdl))
            if column is not None:
                value = column.values[doc] if doc < len(column.values) else 0
                score += math.log(1 + max(value, 0))
            ranked.append(Scored(doc, score))
        ranked.sort(key=lambda r: (-r.score, r.doc))
        return Ranking(ranked, probed, skipped)

    def _refuse(self, terms, *, any, probe, boost, phrase):
        """What a search is refused for before anything is read, in the order
        the other readers check it: a column the file lacks, a phrase in a file
        without positions, a boost in a file without document lengths, which
        has no score to add it to, and a probe that would leave an
        intersection short of a term. Returns the column to boost by."""
        column = None if boost is None else self.column(boost)
        if boost is not None and column is None:
            raise NoColumnError(boost)
        if phrase and not self.flags & FLAG_HAS_POSITIONS:
            raise MokujiError("this index carries no positions, so it cannot test a phrase")
        if column is not None and self.doc_lengths is None:
            raise MokujiError("this index carries no document lengths, so it has no scores to boost")
        _check_limit(probe, "probe")
        if not any and probe is not None and probe < len(terms):
            raise MokujiError("a probe leaving out terms needs `any`: an intersection needs every term")
        return column

    def _phrase(self, present, runs, matched):
        """The documents of `matched` where every term read occurs at its place
        in the query from one starting position: one read per term, for its
        positions, and only here."""
        places = []
        # A term typed twice is one term in the file, so its positions are
        # read once and tested at each of its places.
        read = {}
        for (at, _, entry), run in zip(present, runs):
            if entry.term not in read:
                per_doc = self.positions(entry, run)
                if len(per_doc) != len(run.docs):
                    raise MokujiError("positions disagree with the postings")
                read[entry.term] = {doc: set(p) for doc, p in zip(run.docs, per_doc)}
            places.append((at, read[entry.term]))
        kept = []
        for doc in matched:
            # A document lacking a term cannot hold the phrase, which is what
            # `any` leaves possible.
            if not all(doc in by_doc for _, by_doc in places):
                continue
            first, by_first = places[0]
            if any(all(start - first + at in by_doc[doc] for at, by_doc in places) for start in by_first[doc]):
                kept.append(doc)
        return kept

    def complete(self, typed, limit=10, *, payload_as="text"):
        """The first `limit` documents for what has been typed.

        From the completions section when the prefix has an entry that reaches
        the limit — or lists fewer than it may, so lists them all — which costs
        no request before the payload. Otherwise every term the prefix matches,
        whose runs are united and returned in document order.
        `payload_as="bytes"` gives the payloads as the bytes stored. A limit of
        zero is asked for nothing, and reads nothing; a negative one is refused
        with ValueError.
        """
        _check_payload_as(payload_as)
        _check_limit(limit, every=False)
        normalized = self.normalize(typed)
        docs, from_table = self.complete_docs(normalized, limit)
        requests_before_payload = self.stats.requests
        payloads = self._payloads_as(docs, payload_as)
        return Completion(normalized, from_table, docs, payloads, requests_before_payload)

    def complete_docs(self, normalized, limit):
        """`complete` for a prefix already normalized, without the payload:
        (docs, from_table)."""
        _check_limit(limit, every=False)
        if limit == 0:
            return [], False
        listed = self.completions.entries.get(normalized.encode()) if self.completions else None
        if listed is not None and (limit <= len(listed) or len(listed) < self.completions.docs_per_entry):
            return listed[:limit], True
        entries = self.prefix(normalized, None)
        postings = self.postings_span(entries)
        docs = sorted({doc for p in postings for doc in p.docs})[:limit]
        return docs, False

    def lookup(self, prefix_text, limit=20, *, payload_as="text"):
        """Complete a prefix, returning every matching document with its payload.

        The query goes through the index's own tokenizer first. Without that,
        an index built from `一丁目` is unreachable by anyone typing `一丁目`.
        `limit` counts terms, not documents: a term that names several
        documents returns all of them, so there can be more results than
        `limit`. A limit of zero is asked for nothing, and reads nothing; a
        negative one is refused with ValueError. `payload_as="bytes"` gives the
        payloads as the bytes stored.
        """
        _check_payload_as(payload_as)
        _check_limit(limit)
        normalized = self.normalize(prefix_text)
        entries = self.prefix(normalized, limit)
        postings = self.postings_span(entries)

        # A term may name more than one document — in a dictionary it never
        # does, but `tiny` is not a dictionary, and returning only the first
        # would drop results silently. Documents are collected in ascending
        # order so that the payload reads share blocks.
        wanted = sorted({doc for p in postings for doc in p.docs})
        payloads = dict(zip(wanted, self._payloads_as(wanted, payload_as)))

        results = []
        for entry, p in zip(entries, postings):
            term = entry.term.decode("utf-8", "replace")
            results.extend(LookupResult(term, doc, payloads[doc]) for doc in p.docs)
        return Lookup(normalized, results)


# --- a collection -----------------------------------------------------------


@dataclass(frozen=True)
class Hit:
    """One document of a collection: its segment, and its ID there."""

    segment: int
    doc: int


@dataclass(frozen=True)
class Consulted:
    segment: int
    from_table: bool


@dataclass
class CollectionCompletion:
    """What a collection's completion found, and how."""

    normalized: str
    hits: list
    consulted: list
    payloads: list
    requests_before_payload: int


@dataclass
class CollectionStats:
    requests: int = 0
    bytes: int = 0
    # The most requests any one segment made.
    round_trips: int = 0


@dataclass
class CollectionSearch:
    """What a collection's search found: every live document holding every
    term, in collection order, and the first `limit` with their payload."""

    terms: list
    matched: int
    hits: list
    payloads: list


# --- manifests ----------------------------------------------------------------

# The version of MANIFEST.md this reader implements.
MANIFEST_VERSION = "0.1"


def _is_uint(value):
    # A u64, as the Rust crate reads it: JSON has no bound, so one is set here.
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 0xFFFFFFFFFFFFFFFF


def _content_hash_ok(text):
    algorithm, colon, digest = text.partition(":")
    return bool(colon and algorithm and digest) and all(c in "0123456789abcdef" for c in digest)


def check_manifest(value):
    """A manifest already decoded from JSON, checked as `parse_manifest` checks
    it, with only the keys MANIFEST.md defines: `deletes` and `companions`
    always lists, and `region` None when the segment states none.

    Unknown keys are dropped, as they are ignored in a file's metadata: a later
    version may add one, and a reader of this one still reads the rest.
    """

    def manifest_error(detail):
        return MokujiError(f"manifest: {detail}")

    if not isinstance(value, dict):
        raise manifest_error("not a JSON object")
    version = value.get("mokuji_manifest")
    generation = value.get("generation")
    segments = value.get("segments")
    if not isinstance(version, str):
        raise manifest_error("mokuji_manifest is not text")
    if not _is_uint(generation):
        raise manifest_error("generation is not an unsigned integer")
    if not isinstance(segments, list):
        raise manifest_error("segments is not a list")
    if version.split(".")[0] != MANIFEST_VERSION.split(".")[0]:
        raise manifest_error(f"version {version} is not one this reader implements")
    if not segments:
        raise manifest_error("a collection has no segments")
    out = []
    for segment in segments:
        if not isinstance(segment, dict):
            raise manifest_error("a segment is not a JSON object")
        path = segment.get("path")
        content_hash = segment.get("content_hash")
        length = segment.get("length")
        deletes = segment.get("deletes", [])
        region = segment.get("region")
        companions = segment.get("companions", [])
        if not isinstance(path, str) or not isinstance(content_hash, str) or not _is_uint(length):
            raise manifest_error("a segment needs a path, a content_hash and a length")
        if not isinstance(deletes, list) or not all(_is_uint(d) for d in deletes):
            raise manifest_error("a segment's deletes are not unsigned integers")
        if region is not None and not (
            isinstance(region, dict)
            and isinstance(region.get("countries"), list)
            and all(isinstance(c, str) for c in region["countries"])
        ):
            raise manifest_error("a segment's region is not a list of countries")
        if not isinstance(companions, list) or not all(
            isinstance(c, dict)
            and isinstance(c.get("path"), str)
            and isinstance(c.get("content_hash"), str)
            and _is_uint(c.get("length"))
            and isinstance(c.get("kind"), str)
            for c in companions
        ):
            raise manifest_error("a companion needs a path, a content_hash, a length and a kind")

        def segment_error(detail):
            return MokujiError(f"segment {path}: {detail}")

        if not path:
            raise manifest_error("a segment has no path")
        if not _content_hash_ok(content_hash):
            raise segment_error("content_hash is not <algorithm>:<hex>")
        if any(b <= a for a, b in zip(deletes, deletes[1:])):
            raise segment_error("deletes are not strictly increasing")
        if region is not None:
            countries = region["countries"]
            if not countries:
                raise segment_error("a region names no country")
            for code in countries:
                if len(code) != 2 or not all("A" <= c <= "Z" for c in code):
                    raise segment_error("a region's countries are ISO 3166-1 alpha-2 codes")
            if len(set(countries)) != len(countries):
                raise segment_error("a region names a country twice")
            region = {"countries": list(countries)}
        # Files bound to the segment (MANIFEST.md §3.4). They are no part of
        # the collection: listed so that a client finds them, and read by
        # nothing here.
        for companion in companions:
            if not companion["path"]:
                raise segment_error("a companion has no path")
            if not _content_hash_ok(companion["content_hash"]):
                raise segment_error("a companion's content_hash is not <algorithm>:<hex>")
            if not companion["kind"]:
                raise segment_error("a companion has no kind")
        companions = [
            {"path": c["path"], "content_hash": c["content_hash"], "length": c["length"], "kind": c["kind"]}
            for c in companions
        ]
        out.append(
            {
                "path": path,
                "content_hash": content_hash,
                "length": length,
                "deletes": list(deletes),
                "region": region,
                "companions": companions,
            }
        )
    return {"mokuji_manifest": version, "generation": generation, "segments": out}


def parse_manifest(text):
    """Parses and checks a manifest (MANIFEST.md §2), as the Rust crate's
    `Manifest::parse` does, refusing what it refuses."""
    def unique(pairs):
        keys = [key for key, _ in pairs]
        if len(set(keys)) != len(keys):
            raise MokujiError("manifest: a key appears twice in one object")
        return dict(pairs)

    try:
        value = json.loads(text, object_pairs_hook=unique)
    except MokujiError:
        raise
    except ValueError as e:
        raise MokujiError(f"manifest: {e}") from None
    return check_manifest(value)


def _country_codes(countries):
    """Countries as a manifest writes them (MANIFEST.md §2): two ASCII
    letters, upper-cased, so that `jp` finds the segments of `JP`."""
    out = []
    for code in countries:
        if not (isinstance(code, str) and len(code) == 2 and code.isascii() and code.isalpha()):
            raise ValueError(f"a country is two ASCII letters, an ISO 3166-1 alpha-2 code, not {code!r}")
        out.append(code.upper())
    return out


def within(manifest, countries):
    """The collection within these countries: every segment whose region
    includes one of them, and every segment with no region, in the same order
    and with the same deletes (MANIFEST.md §7).

    Restricting keeps collection order, so a restricted collection answers as
    the whole one would with the other regions' documents deleted.
    """
    return {
        **manifest,
        "segments": [
            s
            for s in manifest["segments"]
            if not s.get("region") or any(c in countries for c in s["region"]["countries"])
        ],
    }


def manifest_to_json(manifest):
    """The manifest as JSON, one key order and one layout, so that the same
    collection is always written down the same way: the bytes the Rust crate's
    `Manifest::to_json` writes, an empty `deletes`, an absent `region` and an
    empty `companions` left out, and a newline at the end."""
    segments = []
    for s in manifest["segments"]:
        segment = {"path": s["path"], "content_hash": s["content_hash"], "length": s["length"]}
        if s.get("deletes"):
            segment["deletes"] = list(s["deletes"])
        if s.get("region") is not None:
            segment["region"] = {"countries": list(s["region"]["countries"])}
        if s.get("companions"):
            segment["companions"] = [
                {"path": c["path"], "content_hash": c["content_hash"], "length": c["length"], "kind": c["kind"]}
                for c in s["companions"]
            ]
        segments.append(segment)
    document = {
        "mokuji_manifest": manifest["mokuji_manifest"],
        "generation": manifest["generation"],
        "segments": segments,
    }
    return json.dumps(document, indent=2, ensure_ascii=False) + "\n"


def _fetch_json(url):
    request = urllib.request.Request(url, headers={"User-Agent": "mokuji-python", "Cache-Control": "no-cache"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def _check_segment(s, index):
    """What a manifest says of one segment, against the file opened for it."""
    # A reader MUST reject a segment whose length differs from the manifest's
    # (MANIFEST.md §2), so one whose source cannot say its length, which could
    # be any length, is refused as well rather than taken on trust.
    if index.file_length is None:
        raise MokujiError(
            f"{s['path']} cannot be checked against the {s['length']} bytes the manifest says: "
            "its source does not say its length"
        )
    if index.file_length != s["length"]:
        raise MokujiError(f"{s['path']} is {index.file_length} bytes, not the {s['length']} the manifest says")
    deletes = s.get("deletes") or []
    if any(d >= index.num_docs or (i > 0 and d <= deletes[i - 1]) for i, d in enumerate(deletes)):
        raise MokujiError(f"{s['path']} has deletes that are out of order or out of range")


class MokujiCollection:
    """A collection: segments in a manifest's order, less their deletes
    (MANIFEST.md). Every segment is an ordinary Mokuji file, opened on its own."""

    def __init__(self, manifest, segments):
        """Use `open`, or `of` for files already open."""
        # The manifest the collection was made from; None for one of files.
        self.manifest = manifest
        self.segments = segments
        if manifest is None:
            self.deletes = [set() for _ in segments]
        else:
            self.deletes = [set(s.get("deletes") or []) for s in manifest["segments"]]
        # How many segments the manifest lists, before a region left some out.
        self.manifest_segments = len(segments) if manifest is None else len(manifest["segments"])

    @classmethod
    def of(cls, segments, manifest=None):
        """Files already open, as a collection in the order given: with a
        manifest, the one that lists them, in the same order, whose deletes
        then apply; without one, a collection of whole files — one file asked
        as a collection is asked, say. Checks each file against what the
        manifest says of it, and that all were tokenized alike, as `open`
        does, and reads nothing; the manifest itself is taken as given, as
        `parse_manifest` or `check_manifest` left it, since one restricted by
        `within` may list none. The files stay the caller's to close if it
        refuses them."""
        segments = list(segments)
        if manifest is not None:
            if len(segments) != len(manifest["segments"]):
                raise MokujiError(f"{len(manifest['segments'])} segments listed and {len(segments)} given")
            for s, index in zip(manifest["segments"], segments):
                _check_segment(s, index)

        def name(i):
            return manifest["segments"][i]["path"] if manifest is not None else f"segment {i}"

        # A query has to mean the same thing in every segment.
        tokenizer = _field(segments[0].meta, "tokenizer") if segments else None
        for i, index in enumerate(segments):
            if _field(index.meta, "tokenizer") != tokenizer:
                raise MokujiError(f"{name(i)} was tokenized differently from the first segment")
        return cls(manifest, segments)

    @classmethod
    def open(cls, manifest, source_for=None, *, countries=None):
        """Opens a manifest and every segment it names.

        `manifest` is a path or a URL to the JSON, or the manifest already
        parsed. A segment's path is resolved against the manifest's own
        location (MANIFEST.md §2), and `source_for(location)` may supply a
        source for it instead of the reader opening it — a dict of files in
        memory, say. With `countries`, only the segments whose region includes
        one of them, and those with none, are opened (MANIFEST.md §7). Each
        country is two ASCII letters, taken in either case; anything else
        raises ValueError before anything is read, where it would otherwise
        match no region and leave out every segment that states one.
        """
        if countries is not None:
            countries = _country_codes(countries)
        base = None
        if isinstance(manifest, (str, os.PathLike)):
            base = os.fspath(manifest)
            if _is_url(base):
                manifest = _fetch_json(base)
            else:
                with open(base, encoding="utf-8") as f:
                    manifest = json.load(f)
        manifest = check_manifest(manifest)
        listed = len(manifest["segments"])
        if countries is not None:
            manifest = within(manifest, countries)

        def locate(path):
            if base is None:
                return path
            if _is_url(base):
                return urllib.parse.urljoin(base, path)
            return os.path.join(os.path.dirname(base), path)

        segments = []
        try:
            for s in manifest["segments"]:
                location = locate(s["path"])
                # The manifest says each file's length, so even a URL is
                # opened with a read sized to it. A source that says its length
                # is read as its length says, and one that cannot is refused
                # below.
                source = source_for(location) if source_for else location
                segments.append(MokujiIndex.open(source, expected_length=s["length"]))
                # As each opens, so that a file the manifest misdescribes is
                # refused before the rest are opened; `of` checks it again.
                _check_segment(s, segments[-1])
            collection = cls.of(segments, manifest)
        except BaseException:
            for index in segments:
                index.close()
            raise
        collection.manifest_segments = listed
        return collection

    def close(self):
        for index in self.segments:
            index.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def reset_stats(self):
        for index in self.segments:
            index.reset_stats()

    @property
    def stats(self):
        """Requests and bytes, summed; and the most requests any one segment made."""
        per = [s.stats for s in self.segments]
        return CollectionStats(
            requests=sum(s.requests for s in per),
            bytes=sum(s.bytes for s in per),
            round_trips=max([0] + [s.requests for s in per]),
        )

    def normalize(self, typed):
        """What a query goes through, the same in every segment. A collection
        with no segment, which a region can leave, has no tokenizer, and takes
        the text as typed; it answers every query with nothing."""
        return self.segments[0].normalize(typed) if self.segments else typed

    def live_in(self, at, normalized, need):
        """One segment's first `need` live documents: the entry, then all it
        lists, then as many again as the segment has deletes (MANIFEST.md
        §3.2). Returns (live, from_table)."""
        if not 0 <= at < len(self.segments):
            raise MokujiError(f"the collection has no segment {at}")
        _check_limit(need, "need", every=False)
        index = self.segments[at]
        deleted = self.deletes[at]
        listed = index.completions.docs_per_entry if index.completions else 0
        from_table = True
        live = []
        for ask in (need, max(listed, need), need + len(deleted)):
            docs, table = index.complete_docs(normalized, ask)
            from_table = from_table and table
            live = [d for d in docs if d not in deleted]
            if len(live) >= need or len(docs) < ask:
                break
        return live[:need], from_table

    def complete(self, typed, limit=10, *, payload_as="text"):
        """The first `limit` live documents, in collection order.
        `payload_as="bytes"` gives the payloads as the bytes stored. A limit of
        zero is asked for nothing, and reads nothing; a negative one is refused
        with ValueError."""
        _check_payload_as(payload_as)
        _check_limit(limit, every=False)
        normalized = self.normalize(typed)
        hits = []
        consulted = []
        for at in range(len(self.segments)):
            if len(hits) >= limit:
                break
            live, from_table = self.live_in(at, normalized, limit - len(hits))
            consulted.append(Consulted(at, from_table))
            hits.extend(Hit(at, doc) for doc in live)
        requests_before_payload = self.stats.requests
        return CollectionCompletion(
            normalized, hits, consulted, self.payloads(hits, payload_as=payload_as), requests_before_payload
        )

    def candidates(self, typed, limit=10, *, payload_as="text"):
        """Every segment's own first `limit`, for a caller that ranks across
        segments by a score of its own (MANIFEST.md §3.3).
        `payload_as="bytes"` gives the payloads as the bytes stored. A limit of
        zero is asked for nothing: no segment is consulted, and nothing is
        read. A negative one is refused with ValueError."""
        _check_payload_as(payload_as)
        _check_limit(limit, every=False)
        normalized = self.normalize(typed)
        asked = range(len(self.segments)) if limit else ()
        lists = [self.live_in(at, normalized, limit) for at in asked]
        hits = [Hit(segment, doc) for segment, (live, _) in enumerate(lists) for doc in live]
        requests_before_payload = self.stats.requests
        return CollectionCompletion(
            normalized,
            hits,
            [Consulted(segment, from_table) for segment, (_, from_table) in enumerate(lists)],
            self.payloads(hits, payload_as=payload_as),
            requests_before_payload,
        )

    def payloads(self, hits, *, payload_as="text"):
        """Payload for hits, one span per segment, in the hits' order: as text,
        or as the bytes stored when `payload_as` is "bytes". A hit is read as
        given, deleted or not: search and complete leave deleted documents
        out, and a hit kept from a collection opened on an earlier manifest is
        the caller's to drop."""
        _check_payload_as(payload_as)
        for hit in hits:
            if not 0 <= hit.segment < len(self.segments):
                raise MokujiError(f"the collection has no segment {hit.segment}")
        out = [None] * len(hits)
        for at, index in enumerate(self.segments):
            mine = sorted(((h.doc, i) for i, h in enumerate(hits) if h.segment == at))
            # A segment with no hit is not asked, so with no hits integer
            # payload is not refused for bytes, as an index asked for none
            # refuses it.
            if not mine:
                continue
            for (_, i), payload in zip(mine, index._payloads_as([doc for doc, _ in mine], payload_as)):
                out[i] = payload
        return out

    def search(self, query, limit=10, *, payload_as="text"):
        """The live documents holding every term the query becomes, in
        collection order: segments in manifest order, documents in each
        segment's. No ranking, which would need a score the segments share.

        Each segment is asked on its own, a term at a time, and a segment that
        lacks a term or has nothing left of the intersection is asked no
        further, as the Rust crate's `Collection::search` does. `matched` counts
        every live document; the first `limit` come with their payload, as the
        bytes stored when `payload_as` is "bytes". A limit of zero is asked for
        nothing: nothing is read, and `matched` is zero too. A negative one is
        refused with ValueError.
        """
        _check_payload_as(payload_as)
        _check_limit(limit)
        if not self.segments:
            return CollectionSearch([query], 0, [], [])
        split = SPLITTERS.get(self.segments[0].tokenizer_id, lambda q: [q])
        terms = split(query)
        if limit == 0:
            return CollectionSearch(terms, 0, [], [])
        hits = []
        for at, index in enumerate(self.segments):
            matched = None
            for term in terms:
                entry = index.exact(term)
                if entry is None:
                    matched = []
                    break
                docs = index.postings_span([entry])[0].docs
                if matched is None:
                    matched = docs
                else:
                    holding = set(docs)
                    matched = [d for d in matched if d in holding]
                if not matched:
                    break
            deleted = self.deletes[at]
            hits.extend(Hit(at, doc) for doc in (matched or []) if doc not in deleted)
        shown = hits[:limit]
        return CollectionSearch(terms, len(hits), shown, self.payloads(shown, payload_as=payload_as))

    @property
    def attributions(self):
        """Each segment's credit, once each, for a caller that shows results."""
        out = []
        for index in self.segments:
            if index.attribution and index.attribution not in out:
                out.append(index.attribution)
        return out
