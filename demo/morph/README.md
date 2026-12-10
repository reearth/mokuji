# A morphological dictionary, a range at a time

A page that splits Japanese into words needs the analyzer's dictionary, at
query time as well as at index time, and IPADIC is tens of megabytes. So the
registered tokenizers split into bigrams instead (`TOKENIZERS.md`). This demo
asks what a split costs if the dictionary is a Mokuji file and the page reads
only the words a text could hold.

The dictionary is two files, `morph-dict` for its words and `morph-matrix`
for its connection costs (PROFILES.md, Candidates), written by
`mokuji/morph`, which splits with them. `split.mjs` prints the splits and
what each read; `measure.mjs` takes the reads apart, round by round.

```sh
./fetch-ipadic.sh
(cd ../../js && npm run build)
node build.mjs mecab-ipadic-2.7.0-20070801.tar.gz mecab-ipadic-2.7.0-20070801 \
  ipadic-matrix.mokuji ipadic.mokuji
node split.mjs ipadic.mokuji ipadic-matrix.mokuji
node measure.mjs ipadic.mokuji ipadic-matrix.mokuji
node compare.mjs ipadic.mokuji ipadic-matrix.mokuji lines.txt   # with mecab installed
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

## The splits

`split.mjs` splits the same seven texts in three rounds after opening (the
header is read at open). すもももももももものうち comes out as MeCab's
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
EOS	51 reads, 129.8 KB after opening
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
| PLATEAU specifications (`../documents`) | 5,000 | 5,000 | 105,010 |
| 青空文庫 (`../aozora`) | 5,000 | 5,000 | 132,264 |

The sentences are the first 5,000 distinct ones, cut at 。, of
`documents.tsv` and of `passages.tsv` as those demos build them.

The first run agreed on 4,319 of the PLATEAU sentences, and nearly all the
rest had — in them. IPADIC is EUC-JP, and seven of its characters become
different Unicode characters by the WHATWG table, which `TextDecoder`
follows, and by JIS X 0208's, which iconv, and so MeCab's build of IPADIC,
follows: ― for —, ～ for 〜, － for −, ∥ for ‖, and ￠ ￡ ￢ for ¢ £ ¬. A text's
— was then no word of the dictionary. `build.mjs` puts JIS's back, and
records that it does (`euc-jp` in the generator's parameters). Of every
cell of EUC-JP that both read, these seven are the only ones that differ.

## What is next

Whether tiles of the matrix read less than rows.

IPADIC is © Nara Institute of Science and Technology, under its own license
(NAIST-2003), which both files record (`license`, `attribution`).
