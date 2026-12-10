// Compares the engine's splits with MeCab's, line by line, over the same
// IPADIC: the surfaces and the parts of speech of each word. Needs the
// `mecab` command with IPADIC as its dictionary.
//
//   node compare.mjs ipadic.mokuji ipadic-matrix.mokuji lines.txt
//
// Prints each line where the two differ, and a count at the end. MeCab is
// asked once, with every line, so that it is fast; the engine splits the
// lines in turn, its surfaces and tiles staying read from one to the next.

import { spawnSync } from "node:child_process";
import { openAsBlob, readFileSync } from "node:fs";
import { MorphDictionary } from "../../js/dist/morph/index.js";

const [dictPath, matrixPath, linesPath] = process.argv.slice(2);
if (!dictPath || !matrixPath || !linesPath) {
  console.error("usage: node compare.mjs <dictionary.mokuji> <matrix.mokuji> <lines.txt>");
  process.exit(2);
}
const lines = readFileSync(linesPath, "utf8")
  .split("\n")
  .map((l) => l.replace(/\r$/, ""))
  .filter((l) => l.trim() !== "");

// MeCab reads a line into a buffer of 8 KB unless told otherwise, and splits
// a longer one in two; so the buffer is made larger than the longest line.
const longest = Math.max(...lines.map((l) => Buffer.byteLength(l)));
const mecab = spawnSync("mecab", ["-b", String(Math.max(8192, longest * 2 + 1))], {
  input: lines.join("\n") + "\n",
  encoding: "utf8",
  maxBuffer: 1 << 30,
});
if (mecab.error || mecab.status !== 0) {
  console.error("mecab could not be run:", mecab.error?.message ?? mecab.stderr);
  process.exit(1);
}
// MeCab ends each line's words with EOS; a word is its surface, a tab, then
// its features, the first four of which are its part of speech.
const theirs = [];
let current = [];
for (const out of mecab.stdout.split("\n")) {
  if (out === "EOS") {
    theirs.push(current);
    current = [];
  } else if (out !== "") {
    const [surface, features] = out.split("\t");
    current.push(`${surface}/${features.split(",").slice(0, 4).join(",")}`);
  }
}
if (theirs.length !== lines.length) throw new Error(`MeCab split ${theirs.length} lines of ${lines.length}`);

const dict = await MorphDictionary.open(await openAsBlob(dictPath), await openAsBlob(matrixPath));
let differ = 0;
for (let i = 0; i < lines.length; i++) {
  const ours = (await dict.split(lines[i])).map((w) => `${w.surface}/${w.pos}`);
  if (ours.join(" ") !== theirs[i].join(" ")) {
    differ++;
    console.log(`${lines[i]}\n  mecab:  ${theirs[i].join(" ")}\n  mokuji: ${ours.join(" ")}`);
  }
}
const reads = dict.index.stats.requests + dict.matrix.stats.requests;
console.log(`${lines.length - differ} of ${lines.length} lines split as MeCab splits them; ${reads} reads in all`);
