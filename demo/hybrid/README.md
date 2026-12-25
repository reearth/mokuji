# Vectors, words, and both

A search box over text has two ways to rank. Words: the passages that share
the question's terms, by BM25. Meaning: the passages whose vectors are
nearest the question's. Each finds what the other misses, and the usual
answer is to run both and fuse their lists, which usually takes a search
server and a model server. Here it takes three static files:

- the model, `demo/embed`'s `ja-256.mokuji`, from which `mokuji/embed`
  turns the question into a vector by reading the pieces it holds;
- the passages' vectors, an `ivf-pq` file as `demo/vector` lays it out,
  clusters as terms and the centroids, codebooks and cluster sizes in
  application section 0x8000, but with bytes for payload: a passage's ID,
  a uint32, and its 32-byte code;
- the passages' bigrams, an ordinary Mokuji file ranked by BM25.

The test is [JQaRA][jqara] (CC BY-SA 4.0): 1,667 Japanese quiz questions,
each with 100 Wikipedia passages, about ten of them marked as answering it.
JQaRA asks a model to rerank each question's 100. Here they are pooled, all
144,372 passages in one corpus, and each question searches all of them,
which is what a search box does.

```sh
python3 -m venv venv && venv/bin/pip install pyarrow tokenizers safetensors numpy
curl -L -o test.parquet https://huggingface.co/datasets/hotchpotch/JQaRA/resolve/main/data/test-00000-of-00001.parquet
venv/bin/python -I jqara.py test.parquet corpus.tsv questions.jsonl
# The model directory, ja-256.mokuji and js/dist as demo/embed makes them.
venv/bin/python -I vectors.py ../embed/model corpus.tsv questions.jsonl ivf.mokuji --source test.parquet
mokuji build corpus.tsv bm25.mokuji --tokenizer bigram \
    --source test.parquet --source-uri https://huggingface.co/datasets/hotchpotch/JQaRA \
    --license CC-BY-SA-4.0 --attribution "JQaRA (hotchpotch), CC BY-SA 4.0"
node search.mjs ../embed/ja-256.mokuji ivf.mokuji bm25.mokuji questions.jsonl --cold 100
```

| File | |
|---|---|
| `ja-256.mokuji`, the model | 9.1 MB |
| `ivf.mokuji`, 1,024 clusters, 32-byte codes | 6.9 MB |
| `bm25.mokuji`, bigrams | 34.0 MB |

## What each finds

nDCG@10 against JQaRA's marks, over all 1,667 questions; recall@100 is how
many of a question's marked passages the first 100 hold. The vector search
probes the 16 nearest clusters; the fusion is reciprocal rank, each
passage scoring 1/(60 + rank) in each list of 100 it is in.

| | nDCG@10 | recall@100 |
|---|---|---|
| vector | 0.388 | 0.725 |
| BM25 | 0.432 | 0.688 |
| **hybrid** | **0.452** | **0.789** |

Hybrid is better than either by both measures.

BM25 here counts a bigram as often as the question has it, as the readers
rank any query. Counting each once was measured at about 0.003 nDCG@10
better and is left out: it would change how every reader ranks, in four
languages, for less than the difference between probing 16 clusters and
64.

`vectors.py` checks the embedding first, on JQaRA's own task: each
question's 100 reranked by cosine give nDCG@10 0.4705 at 1,024 dimensions,
the 0.470 the model's card reports, and 0.4552 at 256. Searching all
144,372 by exact cosine at 256 gives 0.4157, with the questions embedded
in float32 there and from the int8 file here (a cosine of at least 0.9999
to float32, `demo/embed`). The clusters and the codes cost the rest of
the way to 0.388, mostly the codes:

| | vector | hybrid | ivf, a question |
|---|---|---|---|
| 16 clusters probed, 32-byte codes | 0.388 | 0.452 | 140 KB |
| 64 clusters probed, 32-byte codes | 0.394 | 0.460 | |
| 16 clusters probed, 64-byte codes (11.5 MB) | 0.404 | 0.454 | 261 KB |
| exact cosine, every passage | 0.416 | | |

## What each reads

`--cold 100` asks the first 100 questions again on files opened afresh for
each, and counts what each file reads. The files are read whole into memory
and served by range, with their lengths known, as a server answers.

| | Opening | A question, median | A question, most |
|---|---|---|---|
| model | 4 reads, 409 KB | 28 reads, 7 KB | 40 reads, 11 KB |
| ivf | 2 reads, 1,342 KB | 16 reads, 140 KB | 16 reads, 178 KB |
| BM25 | 2 reads, 189 KB | 155 reads, 609 KB | 204 reads, 1,251 KB |

The vector side is cheap once open: a read for each cluster probed, by
document ID, without the dictionary. Opening it is the centroids, 1.05 MB of
float32. BM25 is the costly one: a question, 51 characters at the
median, is some 50 bigrams, any of which may match, and each common one is
a long run of postings. `--probe 16` reads only the 16 rarest, 261 KB,
and costs BM25 0.058 (to 0.374) but hybrid only 0.015 (to 0.437): the
vectors find much of what the dropped bigrams would have.

## With a transformer instead

The static model is what lets a page embed the question from a static file.
Where something can run a transformer, the same layout holds its vectors.
[Ruri v3][ruri] (Apache 2.0) is a family of Japanese embedding models, and
its smallest, `ruri-v3-30m`, gives 256 dimensions, as the static model is
cut to here, so the file is the same size.

```sh
venv/bin/pip install sentence-transformers
venv/bin/python -I vectors.py cl-nagoya/ruri-v3-30m corpus.tsv questions.jsonl ruri.mokuji \
    --encoder ruri --queries ruri.f32 --source test.parquet
node search.mjs --vectors ruri.f32 ruri.mokuji bm25.mokuji questions.jsonl --cold 100
```

The rows below with 64-byte codes add `--bytes 64` to the first, and the one
with 8 clusters `--nprobe 8` to the second.

nDCG@10 over all 1,667 questions; BM25 alone is 0.432, as above:

| | vector | hybrid | ivf, a question |
|---|---|---|---|
| static, 16 clusters probed, 32-byte codes | 0.388 | 0.452 | 140 KB |
| Ruri, 16 clusters probed, 32-byte codes | 0.540 | 0.547 | 133 KB |
| Ruri, 8 clusters probed, 64-byte codes (11.5 MB) | 0.556 | 0.542 | 128 KB |
| Ruri, 16 clusters probed, 64-byte codes | 0.570 | 0.556 | 247 KB |
| Ruri, exact cosine, every passage | 0.583 | | |

Fusing with BM25 helps less, and with 64-byte codes it hurts nDCG@10: the
vectors alone rank better. Whether Ruri was trained on quiz questions like
JQaRA's was not checked; if it was, these numbers flatter it.

What it costs is the encoder. The static model is a 9.1 MB file of which a
question reads a few KB. `ruri-v3-30m` is 147 MB of float32 weights: 105 MB
are its vocabulary's vectors, of which a question needs only its pieces', and
the other 42 MB are the layers, which every question needs whole.
`mokuji/embed` does not run it: `vectors.py` embeds the questions beforehand
and `search.mjs` reads their vectors, so the reads counted above leave the
encoder out.

[jqara]: https://huggingface.co/datasets/hotchpotch/JQaRA
[ruri]: https://huggingface.co/cl-nagoya/ruri-v3-30m
