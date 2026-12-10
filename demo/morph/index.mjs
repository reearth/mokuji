// Indexes documents.tsv, as ../documents builds it, twice with the same
// writer and options: once with `bigram`, as that demo does, and once with
// `x-morph-ipadic` (terms.mjs), so that the two can be compared on the same
// corpus (search.mjs).
//
//   node index.mjs ipadic.mokuji ipadic-matrix.mokuji documents.tsv bigram.mokuji morph.mokuji
//
// A document's text is the first column, its payload the second; each index
// has term frequencies and document lengths, for BM25.

import { openAsBlob, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { MokujiBuilder, encodeMetadata, split, writeParams } from "../../js/dist/index.js";
import { MorphDictionary } from "../../js/dist/morph/index.js";
import { TOKENIZER, terms, tokenizerParams } from "./terms.mjs";

const [dictPath, matrixPath, tsvPath, bigramPath, morphPath] = process.argv.slice(2);
if (!morphPath) {
  console.error("usage: node index.mjs <dictionary.mokuji> <matrix.mokuji> <documents.tsv> <bigram.mokuji> <morph.mokuji>");
  process.exit(2);
}

const tsv = readFileSync(tsvPath);
const rows = tsv
  .toString("utf8")
  .split("\n")
  .filter((l) => l !== "")
  .map((l) => {
    const [text, payload = ""] = l.split("\t");
    return { text, payload };
  });
const source = { contentHash: "sha2-256:" + createHash("sha256").update(tsv).digest("hex") };
const OPTIONS = { docLengths: true };

const encoder = new TextEncoder();
const compare = (a, b) => {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
};

/** An index of `rows` whose terms are `termsOf(text)`. */
async function build(termsOf, tokenizerId, tokenizerParams) {
  const builder = new MokujiBuilder(OPTIONS);
  const postings = new Map();
  for (const { text, payload } of rows) {
    const doc = builder.addDocument(payload);
    for (const t of await termsOf(text)) {
      let byDoc = postings.get(t);
      if (!byDoc) postings.set(t, (byDoc = new Map()));
      byDoc.set(doc, (byDoc.get(doc) ?? 0) + 1);
    }
  }
  const sorted = [...postings.keys()].map((t) => ({ t, bytes: encoder.encode(t) })).sort((a, b) => compare(a.bytes, b.bytes));
  for (const { t, bytes } of sorted) for (const [doc, freq] of postings.get(t)) builder.addPosting(bytes, doc, freq);
  const bytes = await builder.finish(
    encodeMetadata({ sources: [source], generatorParams: writeParams(OPTIONS), tokenizerId, tokenizerParams }),
  );
  return { bytes, terms: sorted.length };
}

const dict = await MorphDictionary.open(await openAsBlob(dictPath), await openAsBlob(matrixPath));
const mb = (n) => `${(n / 1e6).toFixed(2)} MB`;
for (const [path, run] of [
  [bigramPath, () => build((text) => split("bigram", text), "bigram")],
  [morphPath, () => build((text) => terms(dict, text), TOKENIZER, tokenizerParams(dict))],
]) {
  const t0 = performance.now();
  const { bytes, terms: n } = await run();
  writeFileSync(path, bytes);
  console.log(`${path}: ${rows.length} documents, ${n} terms, ${mb(bytes.length)}, ${((performance.now() - t0) / 1000).toFixed(1)} s`);
}
