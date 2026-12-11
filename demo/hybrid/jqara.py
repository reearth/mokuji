#!/usr/bin/env python3
"""JQaRA's test split as a corpus and its questions.

JQaRA gives each of its 1,667 questions 100 Wikipedia passages, some marked
relevant, to rerank. Pooled, they are one corpus of 144,372 passages to
search: a question's relevant passages are the ones to find, out of all of
them, which is the harder question a search box asks.

    python3 -I jqara.py test.parquet corpus.tsv questions.jsonl

corpus.tsv: a passage a line, by its ID in JQaRA, in the form `mokuji build`
reads: `<title> <text>\t<id>`, the title and text as one, and the ID as
payload.

questions.jsonl: `{"id", "question", "relevant": [<passage ID>, ...]}`, and
`"candidates"`, the 100 passages JQaRA gives the question, for reranking.

Needs pyarrow.
"""

import json
import sys

import pyarrow.parquet as pq


def clean(s):
    # Tabs and newlines would break a line of the corpus; a space reads the
    # same to both the bigrams and the embedding.
    return " ".join(s.split())


def main():
    src, corpus_path, questions_path = sys.argv[1:4]
    rows = pq.read_table(src, columns=["q_id", "passage_row_id", "label", "text", "title", "question"]).to_pylist()

    passages = {}
    questions = {}
    for r in rows:
        pid = int(r["passage_row_id"])
        passages[pid] = f"{clean(r['title'])} {clean(r['text'])}"
        q = questions.setdefault(r["q_id"], {"id": r["q_id"], "question": r["question"], "relevant": [], "candidates": []})
        q["candidates"].append(pid)
        if r["label"]:
            q["relevant"].append(pid)

    with open(corpus_path, "w", encoding="utf-8") as f:
        for pid in sorted(passages):
            f.write(f"{passages[pid]}\t{pid}\n")
    with open(questions_path, "w", encoding="utf-8") as f:
        for q in questions.values():
            q["relevant"] = sorted(set(q["relevant"]))
            f.write(json.dumps(q, ensure_ascii=False) + "\n")
    print(f"{len(passages)} passages, {len(questions)} questions", file=sys.stderr)


if __name__ == "__main__":
    main()
