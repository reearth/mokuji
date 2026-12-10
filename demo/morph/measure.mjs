// What a split costs to read, before there is a split: for each text, the
// lookups a reader makes to find the dictionary words the text holds, the
// surface documents it then reads, and the matrix rows those words need.
// Both files are opened afresh for each text, so that each text counts its
// own reads, as a page's first query does; opening is counted apart.
//
//   node measure.mjs ipadic.mokuji ipadic-matrix.mokuji

import { openAsBlob } from "node:fs";
import { MokujiIndex } from "../../js/dist/index.js";
import { matrixParamsOf, paramsOf } from "../../js/dist/morph/index.js";

const TEXTS = [
  "東京都",
  "形態素解析",
  "国土交通省 都市局",
  "すもももももももものうち",
  "3D都市モデルの整備について",
  "和光市駅から徒歩5分のカフェ",
  "PLATEAUのデータを使ってブラウザで検索したい",
];

const [dictPath, matrixPath] = process.argv.slice(2);
if (!matrixPath || !dictPath) {
  console.error("usage: node measure.mjs <dictionary.mokuji> <matrix.mokuji>");
  process.exit(2);
}

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const sum = (...indexes) => ({
  requests: indexes.reduce((n, i) => n + i.stats.requests, 0),
  bytes: indexes.reduce((n, i) => n + i.stats.bytes, 0),
});

for (const text of TEXTS) {
  const matrix = await MokujiIndex.open(await openAsBlob(matrixPath));
  const dict = await MokujiIndex.open(await openAsBlob(dictPath));
  if (!dict.boundTo(matrix)) throw new Error("the dictionary is not bound to this matrix");
  const opened = sum(matrix, dict);
  const params = paramsOf(dict);
  const { leftSize } = matrixParamsOf(matrix);
  const steps = [];
  const step = async (name, run) => {
    const before = sum(matrix, dict);
    const value = await run();
    const after = sum(matrix, dict);
    steps.push(`${name} ${after.requests - before.requests}/${kb(after.bytes - before.bytes)}`);
    return value;
  };

  const header = JSON.parse((await step("header", () => dict.payloadSpan([params.surfaces])))[0]);
  // Every substring of up to max-length code points: what a reader must ask
  // before it knows which are words.
  const chars = [...text];
  const subs = new Set();
  for (let i = 0; i < chars.length; i++) {
    for (let n = 1; n <= params.maxLength && i + n <= chars.length; n++) subs.add(chars.slice(i, i + n).join(""));
  }
  const terms = [...subs];
  const found = (await step("lookup", () => dict.exactMany(terms))).filter(Boolean);
  const docs = found.map((e) => e.termId).sort((a, b) => a - b);
  const payloads = await step("surfaces", () => dict.payloadSpan(docs));
  const rights = new Set([0]);
  for (const p of payloads) for (const entry of JSON.parse(p)) rights.add(entry[1]);
  // Unknown words only of the categories the text's characters are in:
  // more than a split makes, fewer than every category.
  const own = (cp) => header.ranges.findLast(([first, last]) => first <= cp && cp <= last)?.[2] ?? [0];
  for (const c of new Set(chars.flatMap((ch) => own(ch.codePointAt(0))))) {
    for (const entry of header.unknown[c]) rights.add(entry[1]);
  }
  const rows = await step("rows", () => matrix.payloadSpan([...rights].sort((a, b) => a - b)));
  if (rows.some((r) => JSON.parse(r).length !== leftSize)) throw new Error("a row is not left-size long");

  const total = sum(matrix, dict);
  console.log(
    `${text}: ${terms.length} substrings, ${found.length} words, ${rights.size} rows | ` +
      `open ${opened.requests}/${kb(opened.bytes)} | ${steps.join(", ")} | ` +
      `after open ${total.requests - opened.requests}/${kb(total.bytes - opened.bytes)}`,
  );
}
