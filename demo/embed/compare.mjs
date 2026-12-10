// Holds mokuji/embed to reference.py's answers: the IDs, exactly, and the
// vectors, by the largest difference in any dimension and by cosine. Then
// what a text reads, each from a file just opened.
//
//   node compare.mjs model.mokuji reference.jsonl [--cold 200] [--resident]

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { StaticEmbedding } from "../../js/dist/embed/index.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { cold: { type: "string", default: "200" }, resident: { type: "boolean", default: false } },
});
const options = { residentDictionary: values.resident, residentPayloadOffsets: values.resident };
const [file, refPath] = positionals;
if (!file || !refPath) {
  console.error("usage: node compare.mjs model.mokuji reference.jsonl [--cold N] [--resident]");
  process.exit(2);
}
const bytes = readFileSync(file);
const stats = { reads: 0, bytes: 0 };
// Its length known, as a server's answer gives it, so that the opening read
// is sized to the file.
const source = {
  size: bytes.length,
  read(offset, length) {
    stats.reads++;
    stats.bytes += length;
    return bytes.subarray(offset, offset + length);
  },
};

const refs = readFileSync(refPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const e = await StaticEmbedding.open(source, options);
const dims = e.params.dims;
let same = 0;
let worstDiff = 0;
let worstCos = 1;
let sumCos = 0;
const shown = [];
for (const ref of refs) {
  const tokens = await e.tokenize(ref.text);
  const v = await e.embed(ref.text);
  const ids = tokens.map((t) => t.id);
  if (ids.length === ref.ids.length && ids.every((id, i) => id === ref.ids[i])) same++;
  else if (shown.length < 10) shown.push({ text: ref.text.slice(0, 80), js: tokens.map((t) => t.piece).join("|"), py: ref.tokens.join("|") });
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let d = 0; d < dims; d++) {
    const want = ref.vector[d];
    worstDiff = Math.max(worstDiff, Math.abs(v[d] - want));
    dot += v[d] * want;
    na += v[d] * v[d];
    nb += want * want;
  }
  // Two zero vectors, of a text of no piece, are the same.
  const cos = na && nb ? dot / Math.sqrt(na * nb) : na === nb ? 1 : 0;
  worstCos = Math.min(worstCos, cos);
  sumCos += cos;
}
for (const s of shown) console.log(JSON.stringify(s));
console.log(
  `${same}/${refs.length} IDs the same; vectors: largest difference ${worstDiff.toExponential(2)}, least cosine ${worstCos.toFixed(6)}, mean ${(sumCos / refs.length).toFixed(6)}`,
);

// Reads, each text from a file just opened, so that nothing is held from
// the one before: what a page that embeds one query pays.
const cold = Number(values.cold);
const step = Math.max(1, Math.floor(refs.length / cold));
const per = [];
let opening = null;
for (let i = 0; i < refs.length && per.length < cold; i += step) {
  stats.reads = stats.bytes = 0;
  const fresh = await StaticEmbedding.open(source, options);
  opening ??= { ...stats };
  stats.reads = stats.bytes = 0;
  await fresh.embed(refs[i].text);
  per.push({ ...stats, length: [...refs[i].text].length });
}
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const kb = (n) => (n / 1000).toFixed(0);
console.log(`opening: ${opening.reads} reads, ${kb(opening.bytes)} KB`);
console.log(
  `a text (${per.length}, median ${median(per.map((p) => p.length))} characters): median ${median(per.map((p) => p.reads))} reads, ${kb(median(per.map((p) => p.bytes)))} KB; most ${Math.max(...per.map((p) => p.reads))} reads, ${kb(Math.max(...per.map((p) => p.bytes)))} KB`,
);
