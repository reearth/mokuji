#!/bin/sh
# Fetch the geoid grids this demo tiles: GSI's (国土地理院) models as
# japan-geoid-go embeds them, from one commit of that repository, so that the
# files and their hashes stay put; and NGA's EGM2008 as GeographicLib
# distributes it.
#
#   ./fetch-grids.sh                 # into grids/, beside this script
#
#   gsigeo2011_ver2_2.bin.gz         日本のジオイド2011 (Ver.2.2), land only
#   JPGEO2024+Hrefconv2024.bin.gz    ジオイド2024 with the reference-surface
#                                    correction added, land only
#   JPGEO2024.bin.gz                 ジオイド2024 alone, sea included
#   egm2008-2_5.tar.bz2              EGM2008 on a 2.5′ grid, the whole Earth
#
# One file a grid: a 28-byte header (x_num, y_num, x_denom, y_denom as u16;
# x_min, y_min as f32; ikind as u16; a 10-byte version), then a little-endian
# int32 a point in 0.1 mm, each the difference from left + up − upper-left,
# where "left" at the start of a row is the last point of the row before; the
# whole gzipped once. 9990000 is a point with no value.
#
# EGM2008 is GeographicLib's PGM in a tar archive: a text header whose
# comments give `Offset` and `Scale`, then a big-endian u16 a point, the
# height being offset + scale × the value; rows from 90°N southward, columns
# from 0°E eastward, the last a step short of 360°. tiles.py reads it from the
# archive; height.mjs reads it unpacked, from grids/geoids/.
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
fetch "https://sourceforge.net/projects/geographiclib/files/geoids-distrib/egm2008-2_5.tar.bz2/download" \
  grids/egm2008-2_5.tar.bz2
tar -xjf grids/egm2008-2_5.tar.bz2 -C grids geoids/egm2008-2_5.pgm
