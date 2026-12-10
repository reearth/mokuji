#!/usr/bin/env python3
"""Answer "which polygon holds this point" from an index built by covering.py.

The spatial part of the query is three lines: take the point's geohash, and look
up each prefix of it that the index actually uses. Everything after that is the
client's business — decode the geometry the lookup returned and test the point
against it.

    python3 locate.py reverse.mokuji 35.681236 139.767125

The index records which geohash precisions it holds, as the `geohash-cover`
profile's `precisions` (PROFILES.md) or, in a file built before the registry,
under `geohash-precisions` in its attrs, so a reader learns how many lookups to
make from the file rather than from an agreement with whoever built it. Without that it would have to try every
precision, which is still bounded — just wastefully.
"""

import argparse
import json
import pathlib
import subprocess
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from covering import SCALE, contains, geohash


def attrs(mokuji, path):
    """The application-defined metadata the file carries.

    From `info`, which reads the resident set, and not `verify`, which walks the
    whole file: on a national index that is the difference between a
    millisecond and a minute, for every point.
    """
    out = subprocess.run(
        [mokuji, "info", str(path)], capture_output=True, text=True, check=True
    ).stdout
    found = {}
    declared = {}
    profiles = []
    profile = None
    for line in out.splitlines():
        if not line.startswith("  "):
            # A profile's parameters are the indented lines right after it.
            profile = None
        if line.startswith("attr "):
            key, _, value = line[len("attr ") :].strip().partition(" = ")
            found[key] = value
        elif line.startswith("profile "):
            profile = line[len("profile ") :].strip()
            profiles.append(profile)
        elif profile == "geohash-cover":
            # A profile's parameters, as JSON, under the names files used in
            # attrs before it.
            key, _, value = line.strip().partition(" = ")
            value = json.loads(value)
            old = {"precisions": "geohash-precisions", "fields": "payload-fields"}
            declared[old.get(key, key)] = (
                ",".join(str(v) for v in value) if isinstance(value, list) else value
            )
    # As the libraries read it: the profile's parameters, attrs only in a file
    # that names no profile, and nothing from a file that follows another.
    if profiles:
        return declared if profiles == ["geohash-cover"] else {}
    return found


def lookup(mokuji, path, term):
    """Every document holding `term`, and what the lookup cost."""
    out = subprocess.run(
        [mokuji, "search", str(path), term, "-n", "1000"],
        capture_output=True,
        text=True,
        check=True,
    )
    documents = []
    reads = 0
    # The matches go to stdout, the cost report to stderr.
    for line in out.stdout.splitlines() + out.stderr.splitlines():
        if "\t" in line:
            _, _, payload = line.partition("\t")
            documents.append(payload)
        elif line.startswith("query:"):
            reads = int(line.split()[1])
    return documents, reads


def scale_of(meta):
    """Integers per degree the geometry is stored at, as the file records it.

    The profile's `geometry`, or `--meta geometry=delta-int-1e6` from an
    older build; a file built with
    `covering.py --decimals 5` says `1e5`. Absent, the encoder's default.
    """
    declared = meta.get("geometry", "")
    if declared.startswith("delta-int-1e"):
        return 10 ** int(declared[len("delta-int-1e") :])
    return SCALE


def decode(text, scale=SCALE):
    """The rings encoded by covering.py, back into coordinates."""
    rings = []
    for part in text.split(";"):
        values = [int(v) for v in part.split(",")]
        ring = []
        x = y = 0
        for i in range(0, len(values), 2):
            x += values[i]
            y += values[i + 1]
            ring.append((x / scale, y / scale))
        # covering.py drops the repeated closing vertex; the tests below walk
        # the ring as a closed loop, so put it back.
        ring.append(ring[0])
        rings.append(ring)
    return rings


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("index")
    parser.add_argument("lat", type=float)
    parser.add_argument("lon", type=float)
    parser.add_argument("--mokuji", default="mokuji")
    args = parser.parse_args()

    meta = attrs(args.mokuji, args.index)
    scale = scale_of(meta)
    precisions = [int(p) for p in meta.get("geohash-precisions", "1,2,3,4,5,6,7").split(",")]

    cell = geohash(args.lon, args.lat, max(precisions))
    reads = 0
    candidates = []
    for precision in precisions:
        documents, cost = lookup(args.mokuji, args.index, cell[:precision])
        reads += cost
        candidates.extend(documents)

    answers = []
    for payload in candidates:
        label, _, geometry = payload.partition("|")
        if contains(decode(geometry, scale), args.lon, args.lat):
            answers.append(label)

    print(f"cell      {cell}")
    print(f"lookups   {len(precisions)} ({', '.join(cell[:p] for p in precisions)})")
    print(f"candidate {len(candidates)}")
    print(f"reads     {reads}")
    for answer in answers:
        print(f"answer    {answer}")
    if not answers:
        print("answer    none: the point is outside every polygon in this index")


if __name__ == "__main__":
    main()
