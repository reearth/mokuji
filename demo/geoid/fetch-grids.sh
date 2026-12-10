#!/bin/sh
# Fetch the geoid grids this demo tiles: GSI's (国土地理院) models as
# japan-geoid-go embeds them, from one commit of that repository, so that the
# files and their hashes stay put.
#
#   ./fetch-grids.sh                 # into grids/, beside this script
#
#   gsigeo2011_ver2_2.bin.gz         日本のジオイド2011 (Ver.2.2), land only
#   JPGEO2024+Hrefconv2024.bin.gz    ジオイド2024 with the reference-surface
#                                    correction added, land only
#   JPGEO2024.bin.gz                 ジオイド2024 alone, sea included
#
# One file a grid: a 28-byte header (x_num, y_num, x_denom, y_denom as u16;
# x_min, y_min as f32; ikind as u16; a 10-byte version), then a little-endian
# int32 a point in 0.1 mm, each the difference from left + up − upper-left,
# where "left" at the start of a row is the last point of the row before; the
# whole gzipped once. 9990000 is a point with no value.
#
# Beside each file, `<file>.source` records where and when it was fetched
# (../provenance.py), which tiles.py records with the grid's hash.
set -eu

COMMIT=9e590e5202ef20b9bdd2fc87c0e921fae3ed5661
BASE="https://raw.githubusercontent.com/eukarya-inc/japan-geoid-go/$COMMIT"
cd "$(dirname "$0")"
fetch() { python3 ../provenance.py fetch "$@"; }

fetch "$BASE/gsigeoid2011/gsigeo2011_ver2_2.bin.gz" grids/gsigeo2011_ver2_2.bin.gz
fetch "$BASE/gsigeoid2024/JPGEO2024%2BHrefconv2024.bin.gz" grids/JPGEO2024+Hrefconv2024.bin.gz
fetch "$BASE/gsigeoid2024geoid/JPGEO2024.bin.gz" grids/JPGEO2024.bin.gz
