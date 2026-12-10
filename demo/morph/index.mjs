// Indexes documents.tsv, as ../documents builds it, with the same writer and
// options several ways: with `bigram`, as that demo does, and with
// `x-morph-ipadic` (terms.mjs) under each of its variants, so that they can
// be compared on the same corpus (search.mjs). Each document is split by the
// dictionary once, and the variants made from its words.
//
//   node index.mjs ipadic.mokuji ipadic-matrix.mokuji documents.tsv out/
//
// Writes out/bigram.mokuji and out/morph-<variant>.mokuji for each variant
// VARIANTS names, and beside each a -pos.mokuji with the terms' positions
// too, for a phrase: a term's place in the document's list of terms, so
// that for a variant that leaves particles out, the words either side of
// one are side by side. A document's text is the first column, its payload
// the second; each index has term frequencies and document lengths, for
// BM25.

import { mkdirSync, openAsBlob, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { MokujiBuilder, encodeMetadata, split, writeParams } from "../../js/dist/index.js";
import { MorphDictionary } from "../../js/dist/morph/index.js";
import { TOKENIZER, VARIANTS, termsOf, tokenizerParams, words } from "./terms.mjs";

const [dictPath, matrixPath, tsvPath, outDir] = process.argv.slice(2);
if (!outDir) {
  console.error("usage: node index.mjs <dictionary.mokuji> <matrix.mokuji> <documents.tsv> <out dir>");
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });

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

/** An index of `rows` whose terms for row `i` are `termsOf(i)`; with
 * `positions`, each term's places in that list too, for a phrase. */
async function build(termsOf, tokenizerId, tokenizerParams, positions = false) {
  const options = { ...OPTIONS, positions };
  const builder = new MokujiBuilder(options);
  const postings = new Map();
  for (let i = 0; i < rows.length; i++) {
    const doc = builder.addDocument(rows[i].payload);
    termsOf(i).forEach((t, at) => {
      let byDoc = postings.get(t);
      if (!byDoc) postings.set(t, (byDoc = new Map()));
      const places = byDoc.get(doc);
      if (places) places.push(at);
      else byDoc.set(doc, [at]);
    });
  }
  const sorted = [...postings.keys()].map((t) => ({ t, bytes: encoder.encode(t) })).sort((a, b) => compare(a.bytes, b.bytes));
  for (const { t, bytes } of sorted) {
    for (const [doc, places] of postings.get(t)) {
      if (positions) builder.addPostingAt(bytes, doc, places);
      else builder.addPosting(bytes, doc, places.length);
    }
  }
  const bytes = await builder.finish(
    encodeMetadata({ sources: [source], generatorParams: writeParams(options), tokenizerId, tokenizerParams }),
  );
  return { bytes, terms: sorted.length };
}

const kb = (n) => `${Math.round(n / 1000)} KB`;
const write = (name, { bytes, terms }) => {
  writeFileSync(join(outDir, name), bytes);
  console.log(`${name}: ${rows.length} documents, ${terms} terms, ${kb(bytes.length)}`);
};

const bigramTerms = rows.map(({ text }) => split("bigram", text));
write("bigram.mokuji", await build((i) => bigramTerms[i], "bigram"));
write("bigram-pos.mokuji", await build((i) => bigramTerms[i], "bigram", undefined, true));

const dict = await MorphDictionary.open(await openAsBlob(dictPath), await openAsBlob(matrixPath));
const t0 = performance.now();
const split_ = [];
for (const { text } of rows) split_.push(await words(dict, text));
console.log(`split ${rows.length} documents in ${((performance.now() - t0) / 1000).toFixed(0)} s`);
for (const [name, options] of Object.entries(VARIANTS)) {
  const terms = split_.map((w) => termsOf(w, options));
  const params = tokenizerParams(dict, options);
  write(`morph-${name}.mokuji`, await build((i) => terms[i], TOKENIZER, params));
  write(`morph-${name}-pos.mokuji`, await build((i) => terms[i], TOKENIZER, params, true));
}
