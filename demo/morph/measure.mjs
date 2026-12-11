// What a split reads: for each text, the reads of the dictionary's file and
// of the matrix's after opening, the files opened afresh for each text, as a
// page's first query opens them. Opening, which reads the header too, is
// counted apart.
//
//   node measure.mjs ipadic.mokuji ipadic-matrix.mokuji [lines.txt [count]]
//
// With a file of lines, one sentence a line, prints the mean and the most
// over its first `count` (300) instead of each of the seven texts.

import { openAsBlob, readFileSync } from "node:fs";
import { MorphDictionary } from "../../js/dist/morph/index.js";

const TEXTS = [
  "東京都",
  "形態素解析",
  "国土交通省 都市局",
  "すもももももももものうち",
  "3D都市モデルの整備について",
  "和光市駅から徒歩5分のカフェ",
  "PLATEAUのデータを使ってブラウザで検索したい",
];

const [dictPath, matrixPath, linesPath, count = "300"] = process.argv.slice(2);
if (!matrixPath || !dictPath) {
  console.error("usage: node measure.mjs <dictionary.mokuji> <matrix.mokuji> [lines.txt [count]]");
  process.exit(2);
}

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const dictBlob = await openAsBlob(dictPath);
const matrixBlob = await openAsBlob(matrixPath);

async function measure(text) {
  const dict = await MorphDictionary.open(dictBlob, matrixBlob);
  const opened = dict.index.stats.bytes + dict.matrix.stats.bytes;
  dict.index.resetStats();
  dict.matrix.resetStats();
  await dict.split(text);
  const { index, matrix } = dict;
  return {
    opened,
    words: { requests: index.stats.requests, bytes: index.stats.bytes },
    costs: { requests: matrix.stats.requests, bytes: matrix.stats.bytes },
  };
}

if (linesPath) {
  const lines = readFileSync(linesPath, "utf8").split("\n").filter(Boolean).slice(0, Number(count));
  const all = [];
  for (const line of lines) all.push(await measure(line));
  const mean = (f) => all.reduce((n, m) => n + f(m), 0) / all.length;
  const most = (f) => Math.max(...all.map(f));
  const row = (name, f) =>
    `${name}: ${mean((m) => f(m).requests).toFixed(1)} reads, ${kb(mean((m) => f(m).bytes))}, at most ${kb(most((m) => f(m).bytes))}`;
  console.log(`${all.length} sentences, after opening (${kb(all[0].opened)}):`);
  console.log("  " + row("words", (m) => m.words));
  console.log("  " + row("costs", (m) => m.costs));
  console.log("  " + row("both", (m) => ({ requests: m.words.requests + m.costs.requests, bytes: m.words.bytes + m.costs.bytes })));
} else {
  for (const text of TEXTS) {
    const { opened, words, costs } = await measure(text);
    console.log(
      `${text}: open ${kb(opened)} | words ${words.requests}/${kb(words.bytes)} | costs ${costs.requests}/${kb(costs.bytes)} | ` +
        `after open ${words.requests + costs.requests}/${kb(words.bytes + costs.bytes)}`,
    );
  }
}
