// Splits texts with the dictionary build.mjs wrote, and says what each split
// read. Each text opens the files afresh, so that each counts its own reads.
//
//   node split.mjs ipadic.mokuji ipadic-matrix.mokuji [text ...]
//
// With no text, the texts measure.mjs measures. One line a word, as MeCab
// prints it: the surface, a tab, then the part of speech and the
// application's values.

import { openAsBlob } from "node:fs";
import { MorphDictionary } from "../../js/dist/morph/index.js";

const [dictPath, matrixPath, ...given] = process.argv.slice(2);
if (!dictPath || !matrixPath) {
  console.error("usage: node split.mjs <dictionary.mokuji> <matrix.mokuji> [text ...]");
  process.exit(2);
}
const texts = given.length
  ? given
  : [
      "東京都",
      "形態素解析",
      "国土交通省 都市局",
      "すもももももももものうち",
      "3D都市モデルの整備について",
      "和光市駅から徒歩5分のカフェ",
      "PLATEAUのデータを使ってブラウザで検索したい",
    ];

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
for (const text of texts) {
  const dict = await MorphDictionary.open(await openAsBlob(dictPath), await openAsBlob(matrixPath));
  const opened = dict.index.stats.bytes + dict.matrix.stats.bytes;
  const openedRequests = dict.index.stats.requests + dict.matrix.stats.requests;
  const words = await dict.split(text);
  const requests = dict.index.stats.requests + dict.matrix.stats.requests - openedRequests;
  const bytes = dict.index.stats.bytes + dict.matrix.stats.bytes - opened;
  for (const w of words) console.log(`${w.surface}\t${[w.pos, ...w.extra].join(",")}${w.unknown ? "\t(unknown)" : ""}`);
  console.log(`EOS\t${requests} reads, ${kb(bytes)} after opening\n`);
}
