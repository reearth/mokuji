#!/bin/sh
# Fetch what build.mjs reads: mecab-ipadic-2.7.0-20070801, the dictionary
# MeCab and kuromoji split Japanese with, and unpack it here.
#
#   ./fetch-ipadic.sh
#
# The tarball is checked against its SHA-256 before it is unpacked, and that
# hash is the one build.mjs records as both files' source. IPADIC is NAIST's,
# under its own license (SPDX NAIST-2003), which permits redistribution with
# its notice: COPYING, in the unpacked directory.
set -eu

NAME=mecab-ipadic-2.7.0-20070801
SHA256=b62f527d881c504576baed9c6ef6561554658b175ce6ae0096a60307e49e3523

curl -sSL -o "$NAME.tar.gz" \
  "https://sourceforge.net/projects/mecab/files/mecab-ipadic/2.7.0-20070801/$NAME.tar.gz/download"
echo "$SHA256  $NAME.tar.gz" | shasum -a 256 -c -
tar xzf "$NAME.tar.gz"
