// Writes ipadic-matrix.mokuji, a morph-matrix file, and ipadic.mokuji, a
// morph-dict file bound to it (PROFILES.md, Candidates), from
// mecab-ipadic-2.7.0-20070801 as fetch-ipadic.sh unpacks it, with the
// library's own writers (mokuji/morph).
//
//   node build.mjs mecab-ipadic-2.7.0-20070801.tar.gz mecab-ipadic-2.7.0-20070801 ipadic-matrix.mokuji ipadic.mokuji [--block N]
//
// --block is the dictionary's documents per payload block; the matrix has a
// row a block.
//
// IPADIC's files are EUC-JP. An entry's part of speech is its first four
// features, as MeCab's IPADIC output gives them; its base form and reading,
// the seventh and eighth, follow the profile's four as the application's.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeDictionary, writeMatrix } from "../../js/dist/morph/index.js";

const args = process.argv.slice(2);
const blockAt = args.indexOf("--block");
const block = blockAt >= 0 ? Number(args.splice(blockAt, 2)[1]) : 64;
const [tarball, dir, matrixPath, outPath] = args;
if (!tarball || !dir || !matrixPath || !outPath || !(block >= 1)) {
  console.error("usage: node build.mjs <tarball> <unpacked dir> <matrix.mokuji> <dictionary.mokuji> [--block N]");
  process.exit(2);
}

const eucjp = new TextDecoder("euc-jp", { fatal: true });
// TextDecoder maps EUC-JP by the WHATWG table, which for seven cells of JIS
// X 0208 gives Microsoft's characters, where iconv, and so MeCab's own build
// of IPADIC, gives JIS's: ― for —, ～ for 〜, and so on. These are put back,
// so that a split finds — where MeCab does.
const JIS = new Map([
  ["―", "—"], // A1BD —
  ["～", "〜"], // A1C1 〜
  ["∥", "‖"], // A1C2 ‖
  ["－", "−"], // A1DD −
  ["￠", "¢"], // A1F1 ¢
  ["￡", "£"], // A1F2 £
  ["￢", "¬"], // A2CC ¬
]);
const lines = (name) =>
  eucjp
    .decode(readFileSync(join(dir, name)))
    .replace(/[―～∥－￠-￢]/g, (c) => JIS.get(c))
    .split("\n")
    .map((l) => l.replace(/\r$/, ""));

const posOf = (features) => features.slice(0, 4).join(",");
// The base form and the reading, where the dictionary has them.
const extraOf = (features) => features.slice(6, 8);

// The words, file by file in name order, each file's lines in order. MeCab
// allows quoted fields; IPADIC 2.7.0 has none, which this split assumes.
const entries = [];
for (const name of readdirSync(dir).filter((n) => n.endsWith(".csv")).sort()) {
  for (const line of lines(name)) {
    if (line === "") continue;
    const [surface, left, right, cost, ...features] = line.split(",");
    entries.push({ surface, left: +left, right: +right, cost: +cost, pos: posOf(features), extra: extraOf(features) });
  }
}

// matrix.def: "rightSize leftSize", then "right left cost" lines.
const [head, ...cells] = lines("matrix.def").filter((l) => l !== "");
const [rightSize, leftSize] = head.split(/\s+/).map(Number);
// Every cell once: an index out of range would land in another row, and a
// cell left out would cost 0.
if (cells.length !== rightSize * leftSize) throw new Error("matrix.def does not have a line for every cell");
const matrix = new Int32Array(rightSize * leftSize);
const seen = new Uint8Array(rightSize * leftSize);
for (const cell of cells) {
  const [r, l, c] = cell.split(/\s+/).map(Number);
  if (!(Number.isInteger(r) && r >= 0 && r < rightSize && Number.isInteger(l) && l >= 0 && l < leftSize)) {
    throw new Error(`matrix.def has a cell out of range: ${cell}`);
  }
  if (seen[r * leftSize + l]++) throw new Error(`matrix.def gives a cell twice: ${cell}`);
  matrix[r * leftSize + l] = c;
}

// char.def: categories, then code point ranges, later lines winning.
const categories = [];
const ranges = [];
const byName = new Map();
for (const raw of lines("char.def")) {
  const line = raw.replace(/#.*/, "").trim();
  if (line === "") continue;
  const fields = line.split(/\s+/);
  if (fields[0].startsWith("0x")) {
    const [first, last = first] = fields[0].split("..").map((h) => parseInt(h, 16));
    ranges.push([first, last, fields.slice(1).map((n) => byName.get(n))]);
  } else {
    byName.set(fields[0], categories.length);
    categories.push({ name: fields[0], invoke: fields[1] === "1", group: fields[2] === "1", length: +fields[3] });
  }
}
if (categories[0]?.name !== "DEFAULT") throw new Error("char.def does not define DEFAULT first");
if (ranges.some(([, , cats]) => cats.includes(undefined))) throw new Error("char.def names a category it does not define");

// unk.def: "CATEGORY,left,right,cost,features".
const unknown = categories.map(() => []);
for (const line of lines("unk.def")) {
  if (line === "") continue;
  const [name, left, right, cost, ...features] = line.split(",");
  unknown[byName.get(name)].push({ left: +left, right: +right, cost: +cost, pos: posOf(features) });
}

const source = {
  contentHash: "sha2-256:" + createHash("sha256").update(readFileSync(tarball)).digest("hex"),
  uri: "https://sourceforge.net/projects/mecab/files/mecab-ipadic/2.7.0-20070801/mecab-ipadic-2.7.0-20070801.tar.gz",
};

const LICENSE = {
  license: "NAIST-2003",
  attribution: "IPADIC: Copyright 2000, 2001, 2002, 2003 Nara Institute of Science and Technology",
};
const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;

const t0 = performance.now();
const matrixBytes = await writeMatrix({ leftSize, rightSize, matrix, metadata: { sources: [source], ...LICENSE } });
writeFileSync(matrixPath, matrixBytes);
const bytes = await writeDictionary(
  {
    entries,
    categories,
    ranges,
    unknown,
    docsPerPayloadBlock: block,
    // How the entries were read from IPADIC, which a rebuild needs and the
    // source's hash does not say.
    metadata: { sources: [source], ...LICENSE, generatorParams: { "pos-features": 4, "extra-features": [6, 7], "euc-jp": "jis-x-0208" } },
  },
  matrixBytes,
);
writeFileSync(outPath, bytes);
console.log(
  `${matrixPath}: ${rightSize} rows of ${leftSize}, ${mb(matrixBytes.length)}; ` +
    `${outPath}: ${entries.length} entries, ${mb(bytes.length)}, ${block} documents a payload block; ` +
    `${((performance.now() - t0) / 1000).toFixed(1)} s`,
);
