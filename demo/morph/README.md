# A morphological dictionary, a range at a time

A page that splits Japanese into words needs the analyzer's dictionary, at
query time as well as at index time, and IPADIC is tens of megabytes. So the
registered tokenizers split into bigrams instead (`TOKENIZERS.md`). This demo
asks what a split costs if the dictionary is a Mokuji file and the page reads
only the words a text could hold.

The dictionary is two files, `morph-dict` for its words and `morph-matrix`
for its connection costs (PROFILES.md, Candidates), written by
`mokuji/morph`. There is no split yet: `measure.mjs` makes the reads a
split would make, up to the point where the lattice would be built, and
counts them.

```sh
./fetch-ipadic.sh
(cd ../../js && npm run build)
node build.mjs mecab-ipadic-2.7.0-20070801.tar.gz mecab-ipadic-2.7.0-20070801 \
  ipadic-matrix.mokuji ipadic.mokuji
node measure.mjs ipadic-matrix.mokuji ipadic.mokuji
```

IPADIC 2.7.0 is 392,126 entries of 325,871 surfaces, the longest 26 code
points, and a 1,316 × 1,316 matrix. The words are 5.9 MB, 64 surfaces a
payload block, and the matrix 2.9 MB, a row a block.

## What a split reads

For each text, `measure.mjs` reads the dictionary's header; looks up every
substring of up to 26 code points; reads the surfaces it found; and reads
the matrix rows of the start, of those words, and of the unknown-word
entries of the categories the text's characters are in. Each text opens the
files afresh. Opening reads 256 KB of each, the reader's optimistic first
read; it is the same for any text and is left out below.

| Text | Substrings | Words | Rows | Reads | Bytes |
|---|---|---|---|---|---|
| 東京都 | 6 | 5 | 10 | 14 | 44.5 KB |
| 形態素解析 | 15 | 7 | 10 | 18 | 43.3 KB |
| 国土交通省 都市局 | 45 | 11 | 15 | 27 | 72.4 KB |
| すもももももももものうち | 50 | 12 | 29 | 38 | 87.5 KB |
| 3D都市モデルの整備について | 105 | 19 | 34 | 57 | 139.1 KB |
| 和光市駅から徒歩5分のカフェ | 105 | 16 | 29 | 52 | 132.0 KB |
| PLATEAUのデータを使ってブラウザで検索したい | 324 | 23 | 43 | 72 | 195.3 KB |

The reads are four rounds, each made at once: the header, the term blocks,
the surfaces, the rows. Four, because neither file has more than 8,192
payload blocks, so their payload offsets are read when the files open
(`SPEC.md` §5.5.1a); a dictionary of fewer than about 40 surfaces a block
would have more, and a round more to read their offsets. About half the bytes are rows: a row is 1,316
costs, about 2.3 KB compressed, of which a split uses a few.

## Why two files

A file has one payload block size, and the two halves want opposite ones.
With the matrix rows in the words' file, after its header, as an earlier
`build.mjs` wrote it (one file is not kept here), the same reads after
opening came to:

| Text | A document a block | 64 a block | Two files |
|---|---|---|---|
| 東京都 | 81 KB | 219 KB | 44.5 KB |
| 形態素解析 | 88 KB | 361 KB | 43.3 KB |
| 国土交通省 都市局 | 137 KB | 514 KB | 72.4 KB |
| すもももももももものうち | 120 KB | 1,229 KB | 87.5 KB |
| 3D都市モデルの整備について | 213 KB | 1,056 KB | 139.1 KB |
| 和光市駅から徒歩5分のカフェ | 213 KB | 918 KB | 132.0 KB |
| PLATEAUのデータを使ってブラウザで検索したい | 263 KB | 1,852 KB | 195.3 KB |

One file reads 1.3 to 14 times what two do.

A document a block reads each row alone, but each surface alone too, which
compresses worse and puts 327,000 blocks' offsets in chunks. Sixty-four
reads the surfaces well and 64 rows for every row wanted. The whole matrix
is 1.3 MB with brotli, so reading it once is not the answer either.

Two files cost more to open: a second read of 256 KB. On a page's first
text that outweighs what they save, 556 KB against 337 KB for 東京都; from
the second text on, opening is behind it, and the two read less every time.

The dictionary's file names the matrix's documents by context ID, so it is
bound to the matrix file (`SPEC.md` §6.1), and `measure.mjs` checks the pair
before it reads.

## What is next

The split itself: the lattice, the Viterbi search over it, and unknown
words as PROFILES.md describes them, compared with MeCab's splits of the
same texts. After that, whether tiles of the matrix read less than rows.

IPADIC is © Nara Institute of Science and Technology, under its own license
(NAIST-2003), which both files record (`license`, `attribution`).
