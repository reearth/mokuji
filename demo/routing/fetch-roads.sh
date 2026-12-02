#!/bin/sh
# Fetch the roads this demo routes on: Overture Maps' road segments in a box,
# by default the 19 × 17 km around 和光市 (Wakō, Saitama), from 志木 in the
# north-west to 練馬 and 赤羽 in the south and east.
#
#   ./fetch-roads.sh                      # into segments.jsonl
#
# The box is graph.py's BBOX; change both together.
#
# One line a segment: its class, the connectors along it (where it meets
# other segments, as a fraction of its length), its access restrictions
# (graph.py reads the one-way streets from them) and its points. Only the
# classes of road a car takes are kept, without service roads.
#
# Overture's transportation theme is derived from OpenStreetMap and published
# under ODbL 1.0: © OpenStreetMap contributors, Overture Maps Foundation.
# Next to the file, `segments.jsonl.source` records the release it came from
# and when, in the form ../provenance.py writes, for `mokuji build --source`.
# Its hash is of this extract, not of anything at the URI: the URI names the
# release, and this script the box and classes taken from it.
#
# Needs the duckdb command, which reads the release's GeoParquet from S3 by
# range requests: about a minute, and writes 28 MB.
set -eu

RELEASE="2026-11-18.0"
XMIN=139.52
YMIN=35.71
XMAX=139.73
YMAX=35.86
OUT=segments.jsonl
URI="s3://overturemaps-us-west-2/release/$RELEASE/theme=transportation/type=segment/"

duckdb -c "
INSTALL spatial; LOAD spatial; INSTALL httpfs; LOAD httpfs;
SET s3_region = 'us-west-2';
COPY (
  SELECT
    class,
    connectors AS c,
    access_restrictions AS a,
    ST_AsGeoJSON(geometry)::JSON -> 'coordinates' AS g
  FROM read_parquet('${URI}*', hive_partitioning = 1)
  WHERE subtype = 'road'
    AND class IN ('motorway', 'trunk', 'primary', 'secondary', 'tertiary',
                  'residential', 'unclassified', 'living_street')
    AND bbox.xmin < $XMAX AND bbox.xmax > $XMIN
    AND bbox.ymin < $YMAX AND bbox.ymax > $YMIN
  ORDER BY id
) TO '$OUT' (FORMAT json);
"

cat > "$OUT.source" <<EOF
{
  "uri": "$URI",
  "modified": "${RELEASE%.*}",
  "retrieved": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF
echo "$(wc -l < "$OUT" | tr -d ' ') segments in $OUT"
