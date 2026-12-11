// Searches the indexes index.mjs wrote with the same queries, every term
// required, ranked by BM25, and again requiring the terms side by side in
// the order typed (a phrase, marked ⁺), and prints for each what matched
// and what it read: the index's reads, and for x-morph-ipadic the
// dictionary's too, the query having to be split by it first. Each query
// opens everything afresh, as a page's first query does; opening is
// counted apart.
//
//   node search.mjs ipadic.mokuji ipadic-matrix.mokuji out/ [query ...]
//
// The library's reader warns, on stderr, at each open of an index whose
// tokenizer it does not know: here that is every morphological index at
// every query, and expected, so that warning alone is not printed.
const warn = console.warn;
console.warn = (...args) => {
  if (!String(args[0]).startsWith("unknown tokenizer 'x-morph-ipadic'")) warn(...args);
};

import { openAsBlob } from "node:fs";
import { join } from "node:path";
import { MokujiIndex, split as splitBy } from "../../js/dist/index.js";
import { MorphDictionary } from "../../js/dist/morph/index.js";
import { TOKENIZER, VARIANTS, termsOf, tokenizerParams, words } from "./terms.mjs";

const QUERIES = [
  "建築物",
  "京都",
  "東京都",
  "道路",
  "使用する",
  "LOD2の建物",
  "建物の高さ",
  "高さ",
  "テクスチャ",
  "テクスチャを貼り付ける",
  "CityGMLの仕様",
  "道路の幅員",
  "都市計画決定情報",
  "洪水浸水想定区域",
];

const [dictPath, matrixPath, dir, ...given] = process.argv.slice(2);
if (!dir) {
  console.error("usage: node search.mjs <dictionary.mokuji> <matrix.mokuji> <index dir> [query ...]");
  process.exit(2);
}
const dictBlob = await openAsBlob(dictPath);
const matrixBlob = await openAsBlob(matrixPath);
// Each index twice: every term anywhere, and, from its -pos twin, the terms
// side by side in the order typed (`phrase`).
const indexes = [];
for (const [name, file, options] of [["bigram", "bigram", null], ...Object.entries(VARIANTS).map(([n, o]) => [n, `morph-${n}`, o])]) {
  indexes.push([name, await openAsBlob(join(dir, `${file}.mokuji`)), options, false]);
  indexes.push([`${name} ⁺`, await openAsBlob(join(dir, `${file}-pos.mokuji`)), options, true]);
}

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const reads = (...files) => ({
  requests: files.reduce((n, i) => n + i.stats.requests, 0),
  bytes: files.reduce((n, i) => n + i.stats.bytes, 0),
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

/** The best three of `terms` in `index`, by their payloads' last field. */
async function search(index, terms, phrase) {
  const { ranked } = await index.rank(terms, { phrase });
  const shown = ranked.slice(0, 3).map((r) => r.doc);
  const ascending = [...shown].sort((a, b) => a - b);
  const payloads = await index.payloadSpan(ascending);
  const byDoc = new Map(ascending.map((d, i) => [d, payloads[i]]));
  return { matched: ranked.length, top: shown.map((d) => byDoc.get(d).split("|").pop()) };
}

for (const query of given.length ? given : QUERIES) {
  console.log(query);
  // The split, from a fresh open, as each variant's first query would make it.
  const dict = await MorphDictionary.open(dictBlob, matrixBlob);
  const dictOpen = reads(dict.index, dict.matrix);
  dict.index.resetStats();
  dict.matrix.resetStats();
  const split = await words(dict, query);
  const splitReads = reads(dict.index, dict.matrix);
  console.log(`  split by the dictionary: ${splitReads.requests} reads, ${kb(splitReads.bytes)} (open ${kb(dictOpen.bytes)})`);

  for (const [name, blob, options, phrase] of indexes) {
    const index = await MokujiIndex.open(blob);
    const open = reads(index);
    if (!options && index.tokenizerId !== "bigram") throw new Error("bigram.mokuji was not split by bigram");
    if (options && (index.tokenizerId !== TOKENIZER || canonical(index.tokenizerParams) !== canonical(tokenizerParams(dict, options)))) {
      throw new Error(`morph-${name} was not split by this dictionary as terms.mjs splits with its options`);
    }
    index.resetStats();
    const terms = options ? termsOf(split, options) : splitBy("bigram", query);
    const { matched, top } = await search(index, terms, phrase);
    const r = reads(index);
    console.log(
      `  ${name.padEnd(12)} ${JSON.stringify(terms)}: ${matched} matched; ${r.requests} reads, ${kb(r.bytes)} (open ${kb(open.bytes)}) | ${top.join(" / ")}`,
    );
  }
}
