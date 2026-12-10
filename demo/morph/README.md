# A morphological dictionary, a range at a time

A page that splits Japanese into words needs the analyzer's dictionary, at
query time as well as at index time, and IPADIC is tens of megabytes. So the
registered tokenizers split into bigrams instead (`TOKENIZERS.md`). This demo
asks what a split costs if the dictionary is a Mokuji file and the page reads
only the words a text could hold.

The dictionary is two files, `morph-dict` for its words and `morph-matrix`
for its connection costs (PROFILES.md, Candidates), written by
`mokuji/morph`, which splits with them. `split.mjs` prints the splits and
what each read; `measure.mjs` counts what a split reads from each file.

```sh
./fetch-ipadic.sh
(cd ../../js && npm run build)
# documents.tsv and passages.tsv, as ../documents and ../aozora build them
node sentences.mjs ../documents/documents.tsv plateau-order.txt 1000 5000
node sentences.mjs ../aozora/passages.tsv aozora-order.txt 1000 5000
node sentences.mjs ../documents/documents.tsv plateau-lines.txt   # the first 5,000
node sentences.mjs ../aozora/passages.tsv aozora-lines.txt
node build.mjs mecab-ipadic-2.7.0-20070801.tar.gz mecab-ipadic-2.7.0-20070801 \
  ipadic-matrix.mokuji ipadic.mokuji --order plateau-order.txt aozora-order.txt
node split.mjs ipadic.mokuji ipadic-matrix.mokuji
node measure.mjs ipadic.mokuji ipadic-matrix.mokuji
node measure.mjs ipadic.mokuji ipadic-matrix.mokuji plateau-lines.txt   # and aozora-lines.txt
node compare.mjs ipadic.mokuji ipadic-matrix.mokuji plateau-lines.txt   # with mecab installed; and aozora-lines.txt
```

IPADIC 2.7.0 is 392,126 entries of 325,871 surfaces, the longest 26 code
points, and a 1,316 × 1,316 matrix. The words are 6.0 MB, 64 surfaces a
payload block, and the matrix 3.5 MB, each row in six tiles of 256 costs,
a tile a block. Without `--order` the left IDs are IPADIC's, and with
`--columns 1316` a row is one tile: 2.9 MB.

## What a split reads

For each text, `measure.mjs` opens the two files afresh, as a page's first
query does, and splits it. Opening reads 256 KB of each, the reader's
optimistic first read, and then the dictionary's header, 2.2 KB: 514 KB in
all, the same for any text, and left out below. After it, with the files as above and with
a row a tile in IPADIC's numbering:

| Text | Reads | Bytes | Of which costs | A row a tile: bytes | Of which costs |
|---|---|---|---|---|---|
| 東京都 | 15 | 26.0 KB | 4.1 KB | 36.4 KB | 14.5 KB |
| 形態素解析 | 20 | 26.0 KB | 5.9 KB | 41.2 KB | 21.3 KB |
| 国土交通省 都市局 | 28 | 46.5 KB | 7.0 KB | 64.1 KB | 24.7 KB |
| すもももももももものうち | 38 | 40.5 KB | 19.5 KB | 74.5 KB | 53.7 KB |
| 3D都市モデルの整備について | 61 | 81.8 KB | 20.8 KB | 136.8 KB | 76.1 KB |
| 和光市駅から徒歩5分のカフェ | 57 | 85.5 KB | 17.1 KB | 129.9 KB | 61.8 KB |
| PLATEAUのデータを使ってブラウザで検索したい | 74 | 123.4 KB | 29.2 KB | 192.4 KB | 98.5 KB |

And over 300 sentences, each from a fresh open, the first 300 of the 5,000
`compare.mjs` used below, none of them among those the left IDs were
ordered by:

| Sentences | Reads | Bytes | Of which costs | Most | A row a tile: bytes | Of which costs | Most |
|---|---|---|---|---|---|---|---|
| PLATEAU specifications | 142 | 198 KB | 47 KB | 598 KB | 310 KB | 160 KB | 803 KB |
| 青空文庫 | 128 | 149 KB | 55 KB | 448 KB | 265 KB | 171 KB | 749 KB |

The reads are three rounds, each made at once: the term blocks, the
surfaces, the tiles. Three, because neither file has more than 8,192
payload blocks, so their payload offsets are read when the files open
(`SPEC.md` §5.5.1a); a dictionary of fewer than about 40 surfaces a block,
or a matrix of narrower tiles, would have more, and a round more to read
their offsets. With the same ordering and a tile a block, tiles of 128 read
about as much as 256 over 300 PLATEAU sentences, and 64 no less, while 512
read nearly twice the costs (a script kept outside the repository, from
which these tile widths were chosen).

A row is 1,316 costs, about 2.3 KB compressed, of which a split uses a
few: the connections from the words ending at a position to those starting
there. In IPADIC's numbering those few are spread along the row. `build.mjs
--order` counts, for each left ID, how many connections to it the lattices
of the given sentences have, the paths not taken included; numbered by
that, most first, the few gather in a row's first tiles.
Ordering the left IDs by the dictionary alone, by how many words have each
or by its cheapest word, did no better than IPADIC's numbering.

## Why two files

A file has one payload block size, and the two halves want opposite ones.
With the matrix rows in the words' file, after its header, as an earlier
`build.mjs` wrote it (one file is not kept here), the same reads after
opening came to, against two files with a row a tile, as they then were,
and counting the rows of every word found rather than the connections the
lattice has:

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

## The splits

`split.mjs` splits the same seven texts, each from a fresh open. すもももももももものうち comes out as MeCab's
well-known すもも/も/もも/も/もも/の/うち, and 和光市駅から徒歩5分のカフェ
with IPADIC's own 分の, one suffix:

```
和光	名詞,固有名詞,地域,一般,和光,ワコウ
市	名詞,接尾,地域,*,市,シ
駅	名詞,一般,*,*,駅,エキ
から	助詞,格助詞,一般,*,から,カラ
徒歩	名詞,一般,*,*,徒歩,トホ
5	名詞,数,*,*	(unknown)
分の	名詞,接尾,助数詞,*,分の,ブンノ
カフェ	名詞,一般,*,*,カフェ,カフェ
EOS	57 reads, 85.5 KB after opening
```

The rules the split follows, the choice among equal costs and the making of
unknown words included, are written from MeCab 0.996's source
(`tokenizer.cpp`, `viterbi.cpp`, `char_property`), and the tests hold them on
small dictionaries.

## Against MeCab

`compare.mjs` splits each line of a file with the engine and with the
`mecab` command (MeCab 0.996 and IPADIC 2.7.0 from Homebrew), and compares
the words and their parts of speech:

| Text | Sentences | As MeCab splits them | Reads, one dictionary for all |
|---|---|---|---|
| PLATEAU specifications (`../documents`) | 5,000 | 5,000 | 131,816 |
| 青空文庫 (`../aozora`) | 5,000 | 5,000 | 133,663 |

The sentences are the first 5,000 that `sentences.mjs` cuts from
`documents.tsv` and from `passages.tsv` as those demos build them, and the
files are the ones above, their left IDs renumbered and their rows in
tiles. With IPADIC's numbering and a row a tile, the same 10,000 agreed
too.

The first run agreed on 4,319 of the PLATEAU sentences, and nearly all the
rest had — in them. IPADIC is EUC-JP, and seven of its characters become
different Unicode characters by the WHATWG table, which `TextDecoder`
follows, and by JIS X 0208's, which iconv, and so MeCab's build of IPADIC,
follows: ― for —, ～ for 〜, － for −, ∥ for ‖, and ￠ ￡ ￢ for ¢ £ ¬. A text's
— was then no word of the dictionary. `build.mjs` puts JIS's back, and
records that it does (`euc-jp` in the generator's parameters). Of every
cell of EUC-JP that both read, these seven are the only ones that differ.

## An index split by it

`index.mjs` indexes the PLATEAU specifications, `documents.tsv` as
`../documents` builds it, with the same writer and options (term
frequencies and document lengths) several ways: with `bigram`, as that demo
does, and with `x-morph-ipadic`, a private tokenizer that `terms.mjs`
defines, in four variants. That one puts the text through NFKC and
lowercases it, as `bigram` does, splits it with the dictionary, and makes
each word its base form where IPADIC has one (使っ is 使う), leaving
symbols out but for the letters IPADIC counts among them. The variants
differ in two choices its parameters record:

- `all`: nothing else is left out.
- `stop`: particles and auxiliaries (助詞, 助動詞) are left out too.
- `ascii`: words side by side that are all ASCII letters and digits are one
  term, so that lod2 is one, as in `bigram`, not MeCab's lod and 2.
- `stop-ascii`: both.

Its parameters also name the dictionary by IPADIC's hash and by how
`build.mjs` read it. `search.mjs` asks each index the same queries, every
term required, ranked by BM25.

```sh
node index.mjs ipadic.mokuji ipadic-matrix.mokuji ../documents/documents.tsv indexes/
node search.mjs ipadic.mokuji ipadic-matrix.mokuji indexes/ [query ...]
```

| | `bigram` | `all` | `stop` | `ascii` | `stop-ascii` |
|---|---|---|---|---|---|
| Terms | 23,448 | 8,915 | 8,839 | 9,185 | 9,109 |
| Index | 785 KB | 423 KB | 396 KB | 426 KB | 399 KB |

Index sizes are in thousands of bytes, as `index.mjs` prints them; reads
below are in KB of 1,024, as the other measurements here. The `bigram`
index has the terms of the one `../documents` measures, term for term.
Splitting the 2,521 sections took three minutes; the indexes then take a
second each. The library's reader opens the others with a warning, on
stderr, that it does not know the tokenizer, which `search.mjs` does not
print, and its `search` would take a query as one term; `search.mjs`
splits the query itself and calls `rank`. It checks that each index's
tokenizer and parameters are the ones it splits with, and stops if not.

| Query | `bigram` | `all` | `stop` | `ascii` | `stop-ascii` |
|---|---|---|---|---|---|
| 建築物 | 294 | 301 | 301 | 301 | 301 |
| 京都 | 7 | 1 | 1 | 1 | 1 |
| 東京都 | 6 | 6 | 6 | 6 | 6 |
| 道路 | 376 | 374 | 374 | 374 | 374 |
| 使用する | 705 | 833 | 833 | 833 | 833 |
| LOD2の建物 | 9 | 30 | 30 | 18 | 18 |
| 建物の高さ | 20 | 23 | 23 | 23 | 23 |
| 高さ | 574 | 576 | 576 | 576 | 576 |
| テクスチャ | 47 | 47 | 47 | 47 | 47 |
| テクスチャを貼り付ける | 3 | 7 | 7 | 7 | 7 |
| CityGMLの仕様 | 16 | 112 | 112 | 107 | 107 |
| 道路の幅員 | 6 | 26 | 26 | 26 | 26 |
| 都市計画決定情報 | 155 | 172 | 172 | 172 | 172 |
| 洪水浸水想定区域 | 49 | 49 | 49 | 49 | 49 |

Sections matched, every term required. The first result is the same
section in all five indexes for 9 of the 14 queries, and the same in the
four morphological ones for all 14. Where `bigram` and the words differ, it
is what each split is:

- 京都 matches 東京都 by bigrams: six of the seven sections have 京都 only
  in 東京都, as their text shows. As words it is only 京都.
- The four words of 都市計画決定情報 need only be somewhere in a section,
  where its seven bigrams, 市計 and 画決 and 定情 among them, need them side
  by side: 172 sections against 155.
- LOD2 comes apart. MeCab makes letters and digits separate unknown words,
  so lod2 is lod and 2, each matched anywhere in a section: 30 sections
  match. Joined again, as `ascii` does, 18 do. `bigram` keeps ASCII runs
  whole for this reason (TOKENIZERS.md, "Why split where ASCII meets CJK").
- Where a query has a particle, `bigram` is narrower: its 路の and の幅 ask
  for 道路の幅員 written so, where the words, 道路 and 幅員 with or without
  の, ask only for each somewhere: 6 sections against 26.
- 高さ is 高い and さ, its base form and a suffix, so it matches 高く too.

Leaving particles and auxiliaries out changed no count: の, を and the
like are in nearly every section, so requiring them excluded almost
nothing. It made the index 6.5% smaller, and it changed a third result here
and there, ranked without them. It also loses what an auxiliary says: ない
is one, so 使用しない is searched as 使用 and する, the same as 使用する.
Joining ASCII runs changed the counts of the two queries with one, toward
`bigram`'s, and no other count; it moved a third result here and there
too, a section's length, which BM25 weighs, counting lod2 as one term
where it was two.

What a page's first query reads, everything opened afresh: the index, as
much as with `bigram`, between 8 and 39 KB after opening for `all` and
between 9 and 29 KB for `stop-ascii`, against 9 to 46 KB for `bigram`, with
fewer reads for a long query, with fewer terms; and before it, the query's
split, 12 to 65 KB in 10 to 44 reads in three rounds, with the dictionary's
two files opened, 514 KB more than the index's 256 KB. A later query reads
less for its split, since the dictionary keeps the tiles and substrings it
has read.

## Side by side

Beside each index, `index.mjs` writes one with positions too
(`-pos.mokuji`), a term's position its place in the document's list of
terms, and `search.mjs` asks those again with the library's phrase test,
which requires the terms side by side in the order typed (⁺ below). What
a variant leaves out, symbols always and particles and auxiliaries in
`stop`, is left out before positions are counted, so that in `stop`
道路の幅員 asks for 道路 next to 幅員 with any of those between, or none.
`bigram-pos.mokuji` is the index `../documents` builds with `--positions`:
`node search.mjs … 建築物のLOD` gives its 107 matches, and 12 as a phrase.

| | `bigram` | `all` | `stop` | `ascii` | `stop-ascii` |
|---|---|---|---|---|---|
| Index with positions | 2,472 KB | 1,612 KB | 1,381 KB | 1,591 KB | 1,360 KB |

| Query | `bigram` | ⁺ | `all` ⁺ | `stop` ⁺ | `ascii` ⁺ | `stop-ascii` ⁺ |
|---|---|---|---|---|---|---|
| 建築物 | 294 | 294 | 294 | 294 | 294 | 294 |
| 京都 | 7 | 7 | 1 | 1 | 1 | 1 |
| 東京都 | 6 | 6 | 6 | 6 | 6 | 6 |
| 道路 | 376 | 376 | 374 | 374 | 374 | 374 |
| 使用する | 705 | 683 | 795 | 795 | 795 | 795 |
| LOD2の建物 | 9 | 0 | 0 | 1 | 0 | 1 |
| 建物の高さ | 20 | 1 | 1 | 2 | 1 | 2 |
| 高さ | 574 | 574 | 573 | 573 | 573 | 573 |
| テクスチャ | 47 | 47 | 47 | 47 | 47 | 47 |
| テクスチャを貼り付ける | 3 | 1 | 1 | 1 | 1 | 1 |
| CityGMLの仕様 | 16 | 2 | 2 | 2 | 2 | 2 |
| 道路の幅員 | 6 | 3 | 3 | 4 | 3 | 4 |
| 都市計画決定情報 | 155 | 155 | 155 | 155 | 155 | 155 |
| 洪水浸水想定区域 | 49 | 49 | 49 | 49 | 49 | 49 |

Side by side, the words match as many sections as the bigrams do, nearly
query for query: 建築物 294, 都市計画決定情報 155, CityGMLの仕様 2. What is left of
the difference is what words are for:

- 京都 is still 1 against 7: a phrase of one bigram is that bigram, in
  東京都 as anywhere.
- 使用する is 795 against 683: as base forms, 使用し, 使用した and 使用
  される are 使用 and する too, where their bigrams 用し and 用さ are not
  用す.
- With particles left out, the phrase also matches what is written without
  one: 道路幅員, 建物高さ, LOD2建物, which 道路の幅員, 建物の高さ and LOD2の建物
  as bigrams miss.

Positions cost what they cost `bigram`: three to four times the index, a
section that a query asking no phrase does not read, and for a phrase the
positions of every term, 11 to 99 KB after opening here against 8 to 39
without. With positions, the words' index is 55% of the bigrams'
(`stop-ascii`, 1,360 KB against 2,472 KB).

## What is next

Whether the text is normalized before it is looked up, and how an index
split by this dictionary names it (PROFILES.md, `morph-dict`, Open). Of the
variants, joining ASCII runs is the one that mattered alone, and leaving
particles out is the one that mattered with a phrase. Asking for a phrase
is a reader's choice, not the tokenizer's; leaving out and joining are the
tokenizer's to say, and TOKENIZERS.md's to register if it ever is.

IPADIC is © Nara Institute of Science and Technology, under its own license
(NAIST-2003), which both files record (`license`, `attribution`).
