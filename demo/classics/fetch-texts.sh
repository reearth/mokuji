#!/bin/sh
# Fetch what corpus.py reads: the Standard Ebooks editions listed in
# books.txt, each a repository of github.com/standardebooks at the commit
# given there, with only its text and its package document checked out.
#
#   ./fetch-texts.sh               # the commits in books.txt
#   ./fetch-texts.sh --latest      # each repository's latest, written to books.txt
#
# Standard Ebooks dedicates its editions to the public domain (CC0 1.0), and
# the texts are in the United States public domain. The authors here died by
# 1930, so the works are out of copyright in Japan and the EU as well.
set -eu

mkdir -p books
latest=${1:-}
: > books.txt.new
while read -r repo commit; do
  dir="books/$repo"
  if [ ! -d "$dir" ]; then
    git clone -q --filter=blob:none --no-checkout --sparse "https://github.com/standardebooks/$repo.git" "$dir"
    git -C "$dir" sparse-checkout set --no-cone /src/epub/content.opf /src/epub/text/
  fi
  if [ "$latest" = "--latest" ]; then
    git -C "$dir" fetch -q origin
    commit=$(git -C "$dir" rev-parse origin/HEAD)
  elif ! git -C "$dir" cat-file -e "$commit^{commit}" 2>/dev/null; then
    git -C "$dir" fetch -q origin
  fi
  git -C "$dir" checkout -q "$commit"
  echo "$repo $commit" >> books.txt.new
done < books.txt
mv books.txt.new books.txt
echo "$(wc -l < books.txt | tr -d ' ') books"
