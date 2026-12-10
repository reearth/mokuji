"""How much a reader should ask for when it opens a file, measured on files.

Opening reads the resident set (SPEC.md §5): the header, the section table and
the sections a reader holds. The reader does not know how large that is until
it has read the table, so it asks for a guess first, and for the rest in a
second read when the guess falls short. This reads the header and section table
of each file given, finds where its resident set ends, and prints how each rule
for the guess would fare over all of them: how many files take a second read,
how many bytes are read that the resident set did not need, and the time that
costs on three links, a round trip and a bandwidth each.

  python3 opening-read.py <file.mokuji>...

A file a reader would refuse at open is left out, and so is a second copy of a
file, by its header, section table and length. A section table past the first
read is counted as part of the resident set, where a reader reads it on its
own; every writer puts it straight after the header.
"""

import hashlib
import os
import struct
import sys

HEADER_LEN = 64
MAGIC = (b"MOKUJI\x00\x00", b"MOKUJIv0")
ENTRY = 24
FLAG_HAS_PAYLOAD = 1 << 1
META, DIGEST, TERM_INDEX, TERM_BLOCK_OFFSETS, COMPLETIONS = 0x0001, 0x0002, 0x0010, 0x0012, 0x0013
PAYLOAD_OFFSETS, DOC_LENGTHS, DOC_ATTRIBUTES, PAYLOAD_OFFSET_INDEX = 0x0031, 0x0032, 0x0033, 0x0034

KiB = 1024
RULES = {
    "16 KiB": lambda n: 16 * KiB,
    "64 KiB": lambda n: 64 * KiB,
    "256 KiB": lambda n: 256 * KiB,
    "a 64th, 16-256 KiB": lambda n: max(16 * KiB, min(256 * KiB, n // 64)),
    "a 128th, 16-256 KiB": lambda n: max(16 * KiB, min(256 * KiB, n // 128)),
    "a 256th, 16-256 KiB": lambda n: max(16 * KiB, min(256 * KiB, n // 256)),
    "a 1024th, 16-256 KiB": lambda n: max(16 * KiB, min(256 * KiB, n // 1024)),
}
LINKS = {"20 ms, 12 MB/s": (0.02, 12e6), "50 ms, 2.5 MB/s": (0.05, 2.5e6), "100 ms, 1 MB/s": (0.1, 1e6)}


def resident_end(path):
    """Where the file's resident set ends, as the readers find it, and what
    identifies a copy of it; None for a file a reader would refuse."""
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        head = f.read(HEADER_LEN)
        if len(head) < HEADER_LEN or head[:8] not in MAGIC or head[8] != 0:
            return None
        flags, count, _, _, table_offset, table_length = struct.unpack_from("<HIQQQI", head, 10)
        if table_offset + table_length > size:
            return None
        f.seek(table_offset)
        table = f.read(table_length)
    if len(table) < count * ENTRY:
        return None
    sections = {}
    for i in range(count):
        section_id, _, offset, length = struct.unpack_from("<HB5xQQ", table, i * ENTRY)
        if offset + length > size:
            return None
        sections[section_id] = offset + length
    wanted = [META, DIGEST, TERM_INDEX, TERM_BLOCK_OFFSETS, COMPLETIONS, DOC_LENGTHS, DOC_ATTRIBUTES]
    if flags & FLAG_HAS_PAYLOAD:
        wanted.append(PAYLOAD_OFFSET_INDEX if PAYLOAD_OFFSET_INDEX in sections else PAYLOAD_OFFSETS)
    end = max([table_offset + table_length] + [sections[s] for s in wanted if s in sections])
    return end, hashlib.sha256(head + table + size.to_bytes(8, "little")).digest()


def main(paths):
    files = {}
    for path in paths:
        found = resident_end(path)
        if found is not None:
            files.setdefault(found[1], (os.path.getsize(path), found[0]))
    files = list(files.values())
    large = sorted(end / size for size, end in files if size >= 1_000_000)
    print(f"{len(files)} files, each once; of the {len(large)} of a megabyte or more, the resident set is")
    if large:
        at = lambda q: large[min(len(large) - 1, int(q * len(large)))] * 100  # noqa: E731
        print(f"  p10 {at(0.1):.2f}%  p50 {at(0.5):.2f}%  p90 {at(0.9):.2f}%  max {large[-1] * 100:.2f}% of the file")
    print()
    print(f"{'first read':<22} {'two reads':>9} {'read past it':>13}  " + "  ".join(f"{k:>16}" for k in LINKS))
    for name, rule in RULES.items():
        two = past = 0
        seconds = dict.fromkeys(LINKS, 0.0)
        for size, end in files:
            asked = min(size, rule(size))
            reads = 1 if asked >= end else 2
            read = max(asked, end)
            two += reads == 2
            past += read - end
            for link, (rtt, bandwidth) in LINKS.items():
                seconds[link] += reads * rtt + read / bandwidth
        print(
            f"{name:<22} {two:>9} {past / 1e6:>10.1f} MB  "
            + "  ".join(f"{seconds[k]:>14.2f} s" for k in LINKS)
        )


if __name__ == "__main__":
    main(sys.argv[1:])
