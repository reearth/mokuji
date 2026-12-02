#!/bin/sh
# Fetch what corpus.py reads: 青空文庫's list of works, and the texts of the
# authors in corpus.py's AUTHORS.
#
#   ./fetch-texts.sh
#
# The list is 青空文庫's own, with provenance.py's record beside it, for
# `mokuji build --source`. The texts are aozorahack/aozorabunko_text, the
# same files unzipped, at a fixed commit, with only the authors' cards
# checked out (about 36 MB): the commit is recorded in the index's metadata.
set -eu

COMMIT=0984f7dc18a2270bdfd2ff99bf14fd1b3ebb4f65
# 青空文庫's person IDs of 夏目漱石, 森鴎外, 樋口一葉, 芥川竜之介, 宮沢賢治,
# 梶井基次郎, 太宰治, 中島敦 and 新美南吉.
PEOPLE="000148 000129 000064 000879 000081 000074 000035 000119 000121"

python3 ../provenance.py fetch --archive-date \
  https://www.aozora.gr.jp/index_pages/list_person_all_extended_utf8.zip list.zip
unzip -o -q list.zip list_person_all_extended_utf8.csv

if [ ! -d aozorabunko_text ]; then
  git clone -q --filter=blob:none --no-checkout --sparse \
    https://github.com/aozorahack/aozorabunko_text.git aozorabunko_text
fi
cd aozorabunko_text
git sparse-checkout set --no-cone $(for p in $PEOPLE; do echo "/cards/$p/"; done)
git checkout -q "$COMMIT"
echo "$(find cards -name '*.txt' | wc -l | tr -d ' ') texts at $COMMIT"
