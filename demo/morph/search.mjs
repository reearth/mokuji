// Searches the two indexes index.mjs wrote with the same queries, every term
// required, ranked by BM25, and prints for each what matched and what it
// read: the index's reads, and for x-morph-ipadic the dictionary's too, the
// query having to be split by it first. Each query opens everything afresh,
// as a page's first query does; opening is counted apart.
//
//   node search.mjs ipadic.mokuji ipadic-matrix.mokuji bigram.mokuji morph.mokuji [query ...]

import { openAsBlob } from "node:fs";
import { MokujiIndex } from "../../js/dist/index.js";
import { MorphDictionary } from "../../js/dist/morph/index.js";
import { TOKENIZER, terms, tokenizerParams } from "./terms.mjs";

const QUERIES = ["建築物", "京都", "東京都", "道路", "使用する", "LOD2の建物", "高さ", "テクスチャ", "都市計画決定情報", "洪水浸水想定区域"];

const [dictPath, matrixPath, bigramPath, morphPath, ...given] = process.argv.slice(2);
if (!morphPath) {
  console.error("usage: node search.mjs <dictionary.mokuji> <matrix.mokuji> <bigram.mokuji> <morph.mokuji> [query ...]");
  process.exit(2);
}
const blobs = await Promise.all([dictPath, matrixPath, bigramPath, morphPath].map((p) => openAsBlob(p)));
const [dictBlob, matrixBlob, bigramBlob, morphBlob] = blobs;

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const reads = (...indexes) => ({
  requests: indexes.reduce((n, i) => n + i.stats.requests, 0),
  bytes: indexes.reduce((n, i) => n + i.stats.bytes, 0),
});
// The file's metadata is canonical CBOR, its keys in their own order.
const canonical = (v) =>
  Array.isArray(v)
    ? `[${v.map(canonical).join(",")}]`
    : v && typeof v === "object"
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
          .join(",")}}`
      : JSON.stringify(v);
const top = (results) => results.slice(0, 3).map((r) => r.payload.split("|").pop());

for (const query of given.length ? given : QUERIES) {
  const bigram = await MokujiIndex.open(bigramBlob);
  const bigramOpen = reads(bigram);
  bigram.resetStats();
  const b = await bigram.search(query, { limit: 3 });
  const bRead = reads(bigram);

  const morph = await MokujiIndex.open(morphBlob);
  const dict = await MorphDictionary.open(dictBlob, matrixBlob);
  if (morph.tokenizerId !== TOKENIZER || canonical(morph.tokenizerParams) !== canonical(tokenizerParams(dict))) {
    throw new Error("the index was not split by this dictionary as terms.mjs splits");
  }
  const morphOpen = reads(morph, dict.index, dict.matrix);
  for (const i of [morph, dict.index, dict.matrix]) i.resetStats();
  const t = await terms(dict, query);
  const split = reads(dict.index, dict.matrix);
  const { ranked } = await morph.rank(t);
  const shown = ranked.slice(0, 3);
  const payloads = await morph.payloadSpan(shown.map((r) => r.doc).sort((x, y) => x - y));
  const order = shown.map((r) => r.doc).sort((x, y) => x - y);
  const m = shown.map((r) => ({ payload: payloads[order.indexOf(r.doc)] }));
  const mRead = reads(morph);

  console.log(`${query}`);
  console.log(
    `  bigram  ${JSON.stringify(b.terms)}: ${b.matched} matched; ${bRead.requests} reads, ${kb(bRead.bytes)} (open ${kb(bigramOpen.bytes)}) | ${top(b.results).join(" / ")}`,
  );
  console.log(
    `  morph   ${JSON.stringify(t)}: ${ranked.length} matched; ${mRead.requests} reads, ${kb(mRead.bytes)}, ` +
      `split ${split.requests} reads, ${kb(split.bytes)} (open ${kb(morphOpen.bytes)}) | ${top(m).join(" / ")}`,
  );
}
