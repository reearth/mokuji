#!/usr/bin/env python3
"""The passages' vectors, as an `ivf-pq` Mokuji file.

Each passage is embedded as `mokuji/embed` embeds a query, the mean of the
static model's rows for its pieces (`demo/embed/reference.py`, which that
engine matches on every line it was compared on), cut to the first `--dims`
of them, as the model's Matryoshka training allows, and normalized, so that
the nearest by Euclidean distance is the nearest by cosine. The vectors are
then clustered and product-quantized as `demo/vector` does, with its own
functions, and written in its layout but for the payload, which is bytes:

  - a cluster is a term, `c` and its number, and its passages are its
    postings and consecutive documents;
  - a document's payload is the passage's ID in JQaRA, a uint32, then its
    code, `--bytes` bytes;
  - application section 0x8000 holds the centroids (float32, clusters ×
    dims), the codebooks (float32, bytes × 256 × dims/bytes) and each
    cluster's size (int32), so a reader reads a cluster by document ID
    without the dictionary.

Before that, a check that the embedding is the model's: each question
reranks the 100 passages JQaRA gives it by cosine, at all 1,024 dimensions,
and nDCG@10 is printed, to set against the 0.470 the model's card reports.

    python3 -I vectors.py <model dir> corpus.tsv questions.jsonl ivf.mokuji

Needs tokenizers, safetensors and numpy, and the Python library at
`python/` in this repository.
"""

import argparse
import hashlib
import json
import math
import pathlib
import sys

import numpy as np
from safetensors.numpy import load_file
from tokenizers import Tokenizer

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent.parent / "python"))
sys.path.insert(0, str(HERE.parent / "vector"))
from ivf import assign, encode_pq, kmeans, train_pq  # noqa: E402
from mokuji import Builder, Metadata, Provenance, WriteOptions  # noqa: E402

SECTION = 0x8000
JQARA = "https://huggingface.co/datasets/hotchpotch/JQaRA"


def embed(tok, weights, texts, batch=2000):
    """Each text's mean row, as StaticEmbedding computes it, in float32."""
    out = np.zeros((len(texts), weights.shape[1]), np.float32)
    for i in range(0, len(texts), batch):
        for j, enc in enumerate(tok.encode_batch(texts[i : i + batch], add_special_tokens=False)):
            if enc.ids:
                out[i + j] = weights[enc.ids].mean(axis=0, dtype=np.float32)
        print(f"  {min(i + batch, len(texts)):,} of {len(texts):,}", file=sys.stderr, end="\r")
    print(file=sys.stderr)
    return out


def sha256(path):
    return "sha2-256:" + hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest()


def normalized(v):
    n = np.linalg.norm(v, axis=1, keepdims=True)
    return v / np.where(n == 0, 1, n)


def ndcg10(ranked, relevant):
    """nDCG@10 with binary gains: what JQaRA reports."""
    dcg = sum(1 / math.log2(i + 2) for i, p in enumerate(ranked[:10]) if p in relevant)
    ideal = sum(1 / math.log2(i + 2) for i in range(min(10, len(relevant))))
    return dcg / ideal if ideal else 0.0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("model")
    parser.add_argument("corpus")
    parser.add_argument("questions")
    parser.add_argument("out")
    parser.add_argument("--source", help="JQaRA's parquet, recorded by its hash beside corpus.tsv")
    parser.add_argument("--dims", type=int, default=256)
    parser.add_argument("--clusters", type=int, default=1024)
    parser.add_argument("--bytes", type=int, default=32, help="bytes per code")
    parser.add_argument("--iterations", type=int, default=12)
    parser.add_argument("--train", type=int, default=50000, help="vectors the quantizers are trained on")
    parser.add_argument("--block", type=int, default=64, help="documents per payload block")
    args = parser.parse_args()

    tok = Tokenizer.from_file(f"{args.model}/tokenizer.json")
    weights = next(iter(load_file(f"{args.model}/model.safetensors").values()))
    if not 0 < args.dims <= weights.shape[1]:
        raise SystemExit(f"--dims is 1 to {weights.shape[1]}")

    texts, pids = [], []
    with open(args.corpus, encoding="utf-8") as f:
        for line in f:
            text, pid = line.rstrip("\n").rsplit("\t", 1)
            texts.append(text)
            pids.append(int(pid))
    with open(args.questions, encoding="utf-8") as f:
        questions = [json.loads(line) for line in f]

    print(f"embedding {len(texts):,} passages", file=sys.stderr)
    full = embed(tok, weights, texts)
    asked = embed(tok, weights, [q["question"] for q in questions])

    # The check: JQaRA's own task, reranking each question's 100.
    row = {pid: i for i, pid in enumerate(pids)}
    for dims in sorted({weights.shape[1], args.dims}, reverse=True):
        p, q = normalized(full[:, :dims]), normalized(asked[:, :dims])
        scores = []
        for qi, question in enumerate(questions):
            cands = question["candidates"]
            sims = p[[row[c] for c in cands]] @ q[qi]
            ranked = [cands[i] for i in np.argsort(-sims, kind="stable")]
            scores.append(ndcg10(ranked, set(question["relevant"])))
        print(f"reranking JQaRA's 100 at {dims} dimensions: nDCG@10 {np.mean(scores):.4f}", file=sys.stderr)

    base = normalized(full[:, : args.dims])
    del full

    # What the clusters and codes cost: every passage, by exact cosine.
    q = normalized(asked[:, : args.dims])
    scores = []
    for i in range(0, len(questions), 256):
        sims = q[i : i + 256] @ base.T
        top = np.argsort(-sims, axis=1)[:, :10]
        for j, row10 in enumerate(top):
            scores.append(ndcg10([pids[k] for k in row10], set(questions[i + j]["relevant"])))
    print(f"searching all {len(base):,} by exact cosine at {args.dims} dimensions: nDCG@10 {np.mean(scores):.4f}", file=sys.stderr)
    rng = np.random.default_rng(0)
    learn = base[rng.choice(len(base), min(args.train, len(base)), replace=False)]

    print(f"clustering into {args.clusters}", file=sys.stderr)
    centroids = kmeans(learn, args.clusters, args.iterations)
    labels = assign(base, centroids)
    print(f"training {args.bytes}-byte codes", file=sys.stderr)
    books = train_pq(learn - centroids[assign(learn, centroids)], args.bytes)
    codes = encode_pq(base - centroids[labels], books)
    sizes = np.bincount(labels, minlength=args.clusters).astype(np.int32)

    # Cluster order, so that a cluster's documents are consecutive; by
    # passage ID within one.
    order = np.argsort(labels, kind="stable")
    width = len(str(args.clusters - 1))
    options = WriteOptions(docs_per_payload_block=args.block, has_freqs=False)
    builder = Builder(options)
    for doc, i in enumerate(order):
        builder.add_document(int(pids[i]).to_bytes(4, "little") + codes[i].tobytes())
    first = np.concatenate([[0], np.cumsum(sizes)[:-1]])
    for c in range(args.clusters):
        for doc in range(int(first[c]), int(first[c] + sizes[c])):
            builder.add_posting(f"c{c:0{width}d}", doc)
    builder.add_section(SECTION, centroids.astype("<f4").tobytes() + books.astype("<f4").tobytes() + sizes.astype("<i4").tobytes())
    meta = Metadata(
        # The corpus as read, and the dataset it was cut from, as `mokuji build`
        # records an input and a --source with --source-uri.
        sources=[Provenance(content_hash=sha256(args.corpus), uri=None, retrieved=None, modified=None)]
        + ([Provenance(content_hash=sha256(args.source), uri=JQARA, retrieved=None, modified=None)] if args.source else []),
        license="CC-BY-SA-4.0",
        attribution="JQaRA (hotchpotch), CC BY-SA 4.0",
        generator_params=options.params(),
        attrs={
            "index": "ivf-pq",
            "clusters": args.clusters,
            "code-bytes": args.bytes,
            # As demo/vector records it: no cluster padded to a block.
            "align": 0,
            "dims": args.dims,
            "section": SECTION,
            "embedding": "hotchpotch/static-embedding-japanese",
        },
    )
    data = builder.finish(meta.encode())
    pathlib.Path(args.out).write_bytes(data)
    print(
        f"wrote {args.out}: {len(base):,} vectors, {len(data) / 1e6:.1f} MB; "
        f"cluster sizes min {sizes.min()}, median {int(np.median(sizes))}, max {sizes.max()}",
        file=sys.stderr,
    )


if __name__ == "__main__":
    main()
