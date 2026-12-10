// Sentences, one a line, from a file of documents as ../documents and
// ../aozora build them (text, a tab, the rest): each document's text cut
// after 。, those under four characters and those seen before left out.
//
//   node sentences.mjs documents.tsv lines.txt [count] [skip]
//
// Writes `count` sentences (5,000) after the first `skip` (0), so that the
// sentences a build orders the left IDs by and those it is measured on can
// be told apart.

import { readFileSync, writeFileSync } from "node:fs";

const [input, output, count = "5000", skip = "0"] = process.argv.slice(2);
if (!input || !output || !(Number(count) >= 1) || !(Number(skip) >= 0)) {
  console.error("usage: node sentences.mjs <documents.tsv> <lines.txt> [count] [skip]");
  process.exit(2);
}
const want = Number(skip) + Number(count);
const seen = new Set();
const out = [];
for (const row of readFileSync(input, "utf8").split("\n")) {
  for (const s of row.split("\t")[0].split(/(?<=。)/)) {
    const t = s.trim();
    if ([...t].length < 4 || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  if (out.length >= want) break;
}
const lines = out.slice(Number(skip), want);
writeFileSync(output, lines.join("\n") + "\n");
console.log(`${lines.length} sentences -> ${output}`);
