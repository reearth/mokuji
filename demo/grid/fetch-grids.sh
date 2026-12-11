#!/bin/sh
# Fetch the grids this demo tiles: NGA's EGM2008 as GeographicLib
# distributes it, and Mapterhorn's terrain tiles round Mt. Fuji.
#
#   ./fetch-grids.sh                 # both, into grids/, beside this script
#   ./fetch-grids.sh terrain         # the terrain alone, 9 tiles, 1.09 MB
#
#   egm2008-2_5.tar.bz2              EGM2008 on a 2.5′ grid, the whole Earth
#   mapterhorn/12-<x>-<y>.webp       Mapterhorn's tiles at zoom 12, x 3625–3627,
#                                    y 1616–1618: 138.6–138.9°E, 35.2–35.5°N
#
# EGM2008 is GeographicLib's PGM in a tar archive: a text header whose
# comments give `Offset` and `Scale`, then a big-endian u16 a point, the
# height being offset + scale × the value; rows from 90°N southward, columns
# from 0°E eastward, the last a step short of 360°. tiles.py reads it from the
# archive; height.mjs reads it unpacked, from grids/geoids/.
#
# A Mapterhorn tile is a 512-pixel WebP in Web Mercator, Terrarium-encoded: a
# pixel is R × 256 + G + B / 256 − 32768 metres. In Japan Mapterhorn draws on
# GSI's (国土地理院) 基盤地図情報 DEM, and on Copernicus GLO-30 (DLR e.V.,
# Airbus Defence and Space GmbH, provided under COPERNICUS by the European
# Union and ESA) as its global base; which made a given tile at zoom 12 is not stated tile by tile
# (https://mapterhorn.com/attribution). README.md gives the credits in full.
# Mapterhorn sets no rate limit on its tiles and asks that anything in bulk
# be taken from its PMTiles instead; nine tiles are not bulk. tiles.py
# decodes them with `dwebp`, from libwebp (`brew install webp`).
#
# Beside each file, `<file>.source` records where and when it was fetched
# (../provenance.py), which tiles.py records with the file's hash.
set -eu

cd "$(dirname "$0")"
fetch() { python3 ../provenance.py fetch "$@"; }

for x in 3625 3626 3627; do
  for y in 1616 1617 1618; do
    fetch "https://tiles.mapterhorn.com/12/$x/$y.webp" "grids/mapterhorn/12-$x-$y.webp"
  done
done
[ "${1:-}" = terrain ] && exit 0

fetch "https://sourceforge.net/projects/geographiclib/files/geoids-distrib/egm2008-2_5.tar.bz2/download" \
  grids/egm2008-2_5.tar.bz2
tar -xjf grids/egm2008-2_5.tar.bz2 -C grids geoids/egm2008-2_5.pgm
