// Writes ipadic-matrix.mokuji, a morph-matrix file, and ipadic.mokuji, a
// morph-dict file bound to it (PROFILES.md, Candidates), from
// mecab-ipadic-2.7.0-20070801 as fetch-ipadic.sh unpacks it, with the
// library's own writers (mokuji/morph).
//
//   node build.mjs mecab-ipadic-2.7.0-20070801.tar.gz mecab-ipadic-2.7.0-20070801 ipadic-matrix.mokuji ipadic.mokuji
//     [--block N] [--columns N] [--order lines.txt ...]
//
// --block is the dictionary's documents per payload block (64); the matrix
// has a tile a block. --columns is a tile's columns (256; 1316, IPADIC's
// left-size, for a row a tile). --order numbers the left IDs most used
// first in splitting the lines of the files given, one sentence a line, so
// that a row's first tiles hold the connections a split mostly needs; the
// files are recorded among the sources, by their hashes. Without it the
// left IDs are IPADIC's.
//
// IPADIC's files are EUC-JP. An entry's part of speech is its first four
// features, as MeCab's IPADIC output gives them; its base form and reading,
// the seventh and eighth, follow the profile's four as the application's.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MorphDictionary, leftOrder, writeDictionary, writeMatrix } from "../../js/dist/morph/index.js";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 ? Number(args.splice(at, 2)[1]) : fallback;
};
const block = option("--block", 64);
const columnsWanted = option("--columns", 256);
const orderAt = args.indexOf("--order");
// --order takes every argument after it, so it comes after the four files.
const orderBy = orderAt >= 0 ? args.splice(orderAt).slice(1) : [];
const [tarball, dir, matrixPath, outPath] = args;
if (!tarball || !dir || !matrixPath || !outPath || !(block >= 1) || !(columnsWanted >= 1) || (orderAt >= 0 && !orderBy.length)) {
  console.error(
    "usage: node build.mjs <tarball> <unpacked dir> <matrix.mokuji> <dictionary.mokuji> [--block N] [--columns N] [--order lines.txt ...]",
  );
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

const sha256 = (bytes) => "sha2-256:" + createHash("sha256").update(bytes).digest("hex");
const source = {
  contentHash: sha256(readFileSync(tarball)),
  uri: "https://sourceforge.net/projects/mecab/files/mecab-ipadic/2.7.0-20070801/mecab-ipadic-2.7.0-20070801.tar.gz",
};

const LICENSE = {
  license: "NAIST-2003",
  attribution: "IPADIC: Copyright 2000, 2001, 2002, 2003 Nara Institute of Science and Technology",
};
// How the entries were read from IPADIC, which a rebuild needs and the
// source's hash does not say.
const READ = { "pos-features": 4, "extra-features": [6, 7], "euc-jp": "jis-x-0208" };
const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;

const t0 = performance.now();
const build = async ({ columns, order, sources, generatorParams }) => {
  const matrixBytes = await writeMatrix({ leftSize, rightSize, matrix, columns, metadata: { sources, ...LICENSE, generatorParams } });
  const dictBytes = await writeDictionary(
    { entries, categories, ranges, unknown, docsPerPayloadBlock: block, metadata: { sources, ...LICENSE, generatorParams: { ...READ, ...generatorParams } } },
    matrixBytes,
  );
  return { matrixBytes, dictBytes };
};

let sources = [source];
let generatorParams = {};
if (orderBy.length) {
  // A first build, in IPADIC's numbering, to split the lines with; only
  // its words are read, never a cost.
  const first = await build({ columns: leftSize, sources, generatorParams });
  const dict = await MorphDictionary.open(new Blob([first.dictBytes]), new Blob([first.matrixBytes]));
  const counts = new Float64Array(leftSize);
  let sentences = 0;
  for (const path of orderBy) {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (line === "") continue;
      sentences++;
      for (const lefts of (await dict.connections(line)).values()) for (const l of lefts) counts[l]++;
    }
  }
  // Renumbered: the matrix's columns, and every entry's left ID.
  const order = leftOrder(counts);
  const newId = new Int32Array(leftSize);
  order.forEach((old, i) => (newId[old] = i));
  const renumbered = new Int32Array(matrix.length);
  for (let r = 0; r < rightSize; r++) for (let i = 0; i < leftSize; i++) renumbered[r * leftSize + i] = matrix[r * leftSize + order[i]];
  matrix.set(renumbered);
  for (const e of [...entries, ...unknown.flat()]) e.left = newId[e.left];
  sources = [source, ...orderBy.map((path) => ({ contentHash: sha256(readFileSync(path)) }))];
  generatorParams = { "left-order": "most-used", "left-order-sentences": sentences };
}
// Wider than a row is a row; a width that is no whole number is left for
// writeMatrix to refuse.
const columns = Math.min(columnsWanted, leftSize);
const { matrixBytes, dictBytes } = await build({ columns, sources, generatorParams });
writeFileSync(matrixPath, matrixBytes);
writeFileSync(outPath, dictBytes);
console.log(
  `${matrixPath}: ${rightSize} rows of ${leftSize} in tiles of ${columns}, ${mb(matrixBytes.length)}; ` +
    `${outPath}: ${entries.length} entries, ${mb(dictBytes.length)}, ${block} documents a payload block; ` +
    `${orderBy.length ? `left IDs ordered by ${generatorParams["left-order-sentences"]} sentences; ` : ""}` +
    `${((performance.now() - t0) / 1000).toFixed(1)} s`,
);
