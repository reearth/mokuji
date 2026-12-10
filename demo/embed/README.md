# A model a query reads a piece at a time

A static embedding model is a table: a vector for each piece of its
vocabulary, and a text's vector is the mean of its pieces'. No network runs.
What a page needs to embed a query is the tokenizer, to find the pieces,
and the rows of those pieces, a few out of tens of thousands.

So the table can be a Mokuji file. A piece is a term, and its document holds
its vector. The tokenizer, a SentencePiece Unigram model, needs every
piece's score to choose a split, and those are one more document, read with
the header when the file opens. A text then looks up every substring that
could be a piece, and reads the vectors of the pieces its split chose. That
layout is the `static-embedding` profile candidate (PROFILES.md), which
a file records as `x-static-embedding` until it is registered, and
`mokuji/embed` (js/README.md) writes and reads it.

The model here is [hotchpotch/static-embedding-japanese][model] (MIT):
32,768 rows of 1,024 dimensions, 134 MB in float32. It is trained with a
Matryoshka loss, so the first dimensions of a row are a smaller model of
their own: its card gives 256 dimensions 98% of the full model's JMTEB
score.

```sh
mkdir model
curl -L -o model/tokenizer.json https://huggingface.co/hotchpotch/static-embedding-japanese/resolve/main/0_StaticEmbedding/tokenizer.json
curl -L -o model/model.safetensors https://huggingface.co/hotchpotch/static-embedding-japanese/resolve/main/0_StaticEmbedding/model.safetensors
(cd ../../js && npm run build)
node build.mjs model ja-256.mokuji --dims 256 --quantization int8
node build.mjs model ja-1024.mokuji --quantization f32
```

| | Dimensions | Stored | File |
|---|---|---|---|
| The model | 1,024 | float32 | 134 MB |
| `ja-1024.mokuji` | 1,024 | float32 | 126.2 MB |
| `ja-256.mokuji` | 256 | int8 | 9.1 MB |

`build.mjs` writes a document a payload block (`--block`, 1 by default):
a vector is a few hundred bytes, and a block of sixteen would read sixteen
for one.

## The same pieces, the same vector

The tokenizer is Hugging Face's `tokenizers`, and its split is what the
model was trained on: a vector is only the model's if the pieces are. So
`mokuji/embed` is held to it. `reference.py` writes, for each line of a
file, the IDs `tokenizers` gives and the mean of the model's rows for them,
as sentence-transformers' `StaticEmbedding` computes it, and `compare.mjs`
asks the same of the Mokuji file.

```sh
python3 -m venv venv && venv/bin/pip install tokenizers safetensors numpy
venv/bin/python -I reference.py model lines.txt reference.jsonl
node compare.mjs ja-1024.mokuji reference.jsonl
node compare.mjs ja-256.mokuji reference.jsonl --resident
```

`lines.txt` is any text, a line each. Ours was 5,000 sentences of the
PLATEAU specifications (`demo/documents`) and 5,000 of Aozora Bunko
(`demo/aozora`), a sentence a line, then `edge.txt`, 33 lines written to
catch the edges: spaces at either end and in a row, tabs, full-width
spaces, emoji and characters outside the BMP, the added tokens with and
without whitespace around them, and their full-width spellings, which NFKC
turns into `<s>` and `<unk>` after the added tokens have been looked for;
Greek capitals, whose lowercase `tokenizers` takes a character at a time;
and characters such as `㋿` whose NFKC came after the tables `tokenizers`
has, which it leaves as they are (`NFKC_LEFT` in `js/src/embed/embed.ts`,
every code point where it and Node 26 differ). `reference.py` adds one line of control characters, which a file of lines
holds awkwardly: 10,034 in all.

| | IDs the same | Largest difference | Least cosine |
|---|---|---|---|
| `ja-1024.mokuji` | 10,034 / 10,034 | 8.1 × 10⁻⁶ | 1.000000 |
| `ja-256.mokuji` | 10,034 / 10,034 | 4.0 × 10⁻² | 0.999923 |

The float32 file differs by the order of the sum. The int8 file is compared
with the first 256 dimensions of the reference, and differs by the
rounding of each row to 255 steps.

## What a text reads

`compare.mjs` then opens the file afresh for each of 200 lines, so that
nothing is held from the one before, and counts what the line reads, as a
page that embeds one query pays. The lines' median is 42 characters.

| `ja-256.mokuji`, opened | Opening | A text, median | A text, most |
|---|---|---|---|
| as it is | 3 reads, 303 KB | 30 reads, 48 KB | 76 reads, 118 KB |
| dictionary and offsets held (`--resident`) | 4 reads, 409 KB | 23 reads, 6 KB | 72 reads, 20 KB |

The reads of a text are made in rounds, each at once: as it is, the term
blocks, then the chunks of payload offsets placing the vectors (32,776
blocks are past the 8,192 above which offsets are chunked), then the
vectors. Held, the dictionary and the offsets cost a read and 106 KB more
to open, and leave a text one round, its pieces' vectors, 264 bytes each,
a read each unless they are neighbours in the file. Most of opening is the
scores: 32,702 float64s, 262 KB. The source gives the file's length, as a
server's answer does, so that the first read is sized to the file; without
it, the first read is 256 KiB.

[model]: https://huggingface.co/hotchpotch/static-embedding-japanese
