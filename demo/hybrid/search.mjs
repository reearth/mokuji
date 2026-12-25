// JQaRA's questions searched three ways over the same 144,372 passages, each
// from a static file and nothing else, as a page would:
//
//   vector  the question embedded by mokuji/embed, then the nearest passages
//           in the ivf-pq file: the nearest clusters' codes, read by
//           document ID, ranked by distance as their codes give it;
//   BM25    the question's bigrams, any of them, ranked by BM25;
//   hybrid  both lists fused by reciprocal rank, 1/(k + rank) summed.
//
// For each, nDCG@10 against JQaRA's relevant passages, and recall at the
// depth each list is taken to. With --cold N, the first N questions are
// asked again on files opened afresh for each, so nothing is held from the
// question before, and what each read is counted, as a page that answers
// one question pays.
//
//   node search.mjs model.mokuji ivf.mokuji bm25.mokuji questions.jsonl
//       [--nprobe 16] [--depth 100] [--rrf 60] [--probe N] [--cold 200]
//
// With --vectors, the first file is the questions' vectors instead of a
// model, as vectors.py --queries writes them for a model mokuji/embed cannot
// run, and what the model costs is not counted:
//
//   node search.mjs --vectors ruri.f32 ruri.mokuji bm25.mokuji questions.jsonl

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { MokujiIndex } from "../../js/dist/index.js";
import { StaticEmbedding } from "../../js/dist/embed/index.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    nprobe: { type: "string", default: "16" },
    depth: { type: "string", default: "100" },
    rrf: { type: "string", default: "60" },
    probe: { type: "string" },
    cold: { type: "string", default: "0" },
    vectors: { type: "boolean", default: false },
  },
});
const [modelPath, ivfPath, bm25Path, questionsPath] = positionals;
if (!questionsPath) {
  console.error("usage: node search.mjs (model.mokuji | --vectors questions.f32) ivf.mokuji bm25.mokuji questions.jsonl [--nprobe N] [--depth N] [--rrf K] [--probe N] [--cold N]");
  process.exit(2);
}
/** A flag's value as a whole number, or the usage error: `Number("abc")` is
 * NaN, and a NaN depth ranks nothing, which reads as a method scoring zero. */
function count(flag, text) {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 0) {
    console.error(`--${flag} takes a whole number, not ${JSON.stringify(text)}`);
    process.exit(2);
  }
  return n;
}
const nprobe = count("nprobe", values.nprobe);
const depth = count("depth", values.depth);
const rrfK = count("rrf", values.rrf);
const probe = values.probe === undefined ? undefined : count("probe", values.probe);
const cold = count("cold", values.cold);

/** A file in memory read as a server would serve it, counting what is read. */
function counted(bytes) {
  const stats = { reads: 0, bytes: 0 };
  return {
    stats,
    source: {
      size: bytes.length,
      read(offset, length) {
        stats.reads++;
        stats.bytes += length;
        return bytes.subarray(offset, offset + length);
      },
    },
  };
}

/** The ivf-pq file opened: its quantizer, from the application section. */
async function openIvf(source) {
  const index = await MokujiIndex.open(source);
  const a = index.attrs ?? {};
  if (a.index !== "ivf-pq") throw new Error("not an ivf-pq file");
  const clusters = Number(a.clusters);
  const m = Number(a["code-bytes"]);
  const dims = Number(a.dims);
  // What the attributes say is checked before it is used to cut the section
  // and the payloads: a file that disagrees with itself would otherwise score
  // undefined codes as NaN distances, which still sort into a table.
  if (![clusters, m, dims].every((n) => Number.isInteger(n) && n > 0) || dims % m !== 0) {
    throw new Error(`clusters ${a.clusters}, code-bytes ${a["code-bytes"]} and dims ${a.dims} are not a quantizer`);
  }
  // A copy of its own, at offset 0, so it can be viewed as floats.
  const blob = await index.applicationSection(Number(a.section));
  if (!blob) throw new Error(`no section ${a.section}`);
  const floats = clusters * dims + m * 256 * (dims / m);
  if (blob.byteLength !== floats * 4 + clusters * 4) {
    throw new Error(`section ${a.section} is ${blob.byteLength} bytes, not the quantizer the attributes describe`);
  }
  const f32 = new Float32Array(blob.buffer, 0, floats);
  const sizes = new Int32Array(blob.buffer, f32.byteLength, clusters);
  const total = sizes.reduce((sum, n) => sum + n, 0);
  if (sizes.some((n) => n < 0) || total !== index.numDocs) {
    throw new Error(`the clusters hold ${total} passages and the file ${index.numDocs}`);
  }
  const first = new Int32Array(clusters);
  for (let c = 1; c < clusters; c++) first[c] = first[c - 1] + sizes[c - 1];
  return { index, clusters, m, dims, centroids: f32.subarray(0, clusters * dims), books: f32.subarray(clusters * dims), sizes, first };
}

/** The `depth` passages nearest `q`, by their codes in the `nprobe` clusters
 * whose centres are nearest it: their IDs in JQaRA, nearest first. */
async function nearest(ivf, q) {
  const { clusters, m, dims, centroids, books, sizes, first } = ivf;
  const dc = [];
  for (let c = 0; c < clusters; c++) {
    let d = 0;
    for (let j = 0; j < dims; j++) d += (q[j] - centroids[c * dims + j]) ** 2;
    dc.push([d, c]);
  }
  dc.sort((x, y) => x[0] - y[0]);
  const probed = dc.slice(0, nprobe).map(([, c]) => c).sort((x, y) => x - y);
  const docs = probed.flatMap((c) => Array.from({ length: sizes[c] }, (_, i) => first[c] + i));
  const payloads = await ivf.index.payloadBytes(docs);
  const w = dims / m;
  const hits = [];
  let at = 0;
  for (const c of probed) {
    // The distance from the residual to each codeword, a table per subspace.
    const table = new Float32Array(m * 256);
    for (let s = 0; s < m; s++) {
      for (let k = 0; k < 256; k++) {
        let d = 0;
        for (let j = 0; j < w; j++) d += (q[s * w + j] - centroids[c * dims + s * w + j] - books[(s * 256 + k) * w + j]) ** 2;
        table[s * 256 + k] = d;
      }
    }
    for (let i = 0; i < sizes[c]; i++, at++) {
      const p = payloads[at];
      if (p.length !== 4 + m) throw new Error(`passage ${docs[at]} has ${p.length} payload bytes, not ${4 + m}`);
      let d = 0;
      for (let s = 0; s < m; s++) d += table[s * 256 + p[4 + s]];
      hits.push([d, new DataView(p.buffer, p.byteOffset, 4).getUint32(0, true)]);
    }
  }
  hits.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  return hits.slice(0, depth).map(([, pid]) => pid);
}

/** The `depth` passages BM25 ranks first for any of the question's bigrams. */
async function bm25(index, question) {
  const found = await index.search(question, { any: true, limit: depth, probe });
  return found.results.map((r) => Number(r.payload));
}

/** Reciprocal rank fusion of ranked lists. */
function fuse(...lists) {
  const score = new Map();
  for (const list of lists) list.forEach((pid, i) => score.set(pid, (score.get(pid) ?? 0) + 1 / (rrfK + i + 1)));
  return [...score].sort((x, y) => y[1] - x[1] || x[0] - y[0]).map(([pid]) => pid);
}

function normalize(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}

function ndcg10(ranked, relevant) {
  let dcg = 0;
  ranked.slice(0, 10).forEach((pid, i) => {
    if (relevant.has(pid)) dcg += 1 / Math.log2(i + 2);
  });
  let ideal = 0;
  for (let i = 0; i < Math.min(10, relevant.size); i++) ideal += 1 / Math.log2(i + 2);
  return ideal ? dcg / ideal : 0;
}

const recall = (ranked, relevant) => (relevant.size ? ranked.filter((pid) => relevant.has(pid)).length / relevant.size : 0);
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const kb = (n) => `${Math.round(n / 1000)} KB`; // as demo/embed counts them

const files = { model: readFileSync(modelPath), ivf: readFileSync(ivfPath), bm25: readFileSync(bm25Path) };
const questions = readFileSync(questionsPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

/** The questions' vectors, made beforehand, answering as a model would. */
function vectorsMade(bytes) {
  const dims = bytes.length / 4 / questions.length;
  if (!Number.isInteger(dims) || dims === 0) throw new Error(`${modelPath} is not a vector for each of ${questions.length} questions`);
  // A copy of its own, at offset 0, so it can be viewed as floats.
  const f32 = new Float32Array(Uint8Array.from(bytes).buffer);
  const row = new Map(questions.map((q, i) => [q.question, i]));
  return { params: { dims }, embed: async (text) => f32.subarray(row.get(text) * dims, (row.get(text) + 1) * dims) };
}
const made = values.vectors ? vectorsMade(files.model) : undefined;

async function openAll() {
  const c = { ivf: counted(files.ivf), bm25: counted(files.bm25) };
  if (!made) c.model = counted(files.model);
  const model = made ?? (await StaticEmbedding.open(c.model.source, { residentDictionary: true, residentPayloadOffsets: true }));
  const ivf = await openIvf(c.ivf.source);
  const text = await MokujiIndex.open(c.bm25.source);
  return { c, model, ivf, text };
}

async function ask(o, question) {
  const q = normalize(await o.model.embed(question));
  const vector = await nearest(o.ivf, q);
  const lexical = await bm25(o.text, question);
  return { vector, lexical, hybrid: fuse(vector, lexical) };
}

// Quality, every question, on files opened once.
const o = await openAll();
if (o.ivf.dims !== o.model.params.dims) throw new Error(`the model gives ${o.model.params.dims} dimensions, the ivf-pq file ${o.ivf.dims}`);
// Both encoders may give the same dimensions, so a mix-up would score noise.
// The questions' vectors do not say which model made them; that they are not
// the static model's passages is what can be checked.
const embedding = o.ivf.index.attrs.embedding;
if ((embedding === "hotchpotch/static-embedding-japanese") === values.vectors) {
  throw new Error(`the ivf-pq file's vectors are by ${embedding}, ${values.vectors ? "which takes a model, not --vectors" : "whose questions take --vectors"}`);
}
const score = { vector: [], lexical: [], hybrid: [] };
const reach = { vector: [], lexical: [], hybrid: [] };
for (const question of questions) {
  const relevant = new Set(question.relevant);
  const lists = await ask(o, question.question);
  for (const k of Object.keys(score)) {
    score[k].push(ndcg10(lists[k], relevant));
    reach[k].push(recall(lists[k].slice(0, depth), relevant));
  }
}
console.log(`${questions.length} questions, ${o.ivf.clusters} clusters, nprobe ${nprobe}, depth ${depth}, RRF k ${rrfK}${probe === undefined ? "" : `, BM25 probe ${probe}`}`);
const names = { vector: "vector", lexical: "BM25", hybrid: "hybrid" };
for (const k of Object.keys(score)) {
  console.log(`${names[k].padEnd(7)} nDCG@10 ${mean(score[k]).toFixed(4)}  recall@${depth} ${mean(reach[k]).toFixed(4)}`);
}

// Reads, on files opened afresh for each question.
if (cold) {
  const opening = { model: [], ivf: [], bm25: [] };
  const per = made ? { ivf: [], bm25: [] } : { model: [], ivf: [], bm25: [] };
  for (const question of questions.slice(0, cold)) {
    const f = await openAll();
    const before = {};
    for (const k of Object.keys(f.c)) {
      opening[k].push({ ...f.c[k].stats });
      before[k] = { ...f.c[k].stats };
    }
    await ask(f, question.question);
    for (const k of Object.keys(f.c)) per[k].push({ reads: f.c[k].stats.reads - before[k].reads, bytes: f.c[k].stats.bytes - before[k].bytes });
  }
  console.log(`reads, ${cold} questions, each on files opened afresh:`);
  for (const k of Object.keys(per)) {
    const open = opening[k][0];
    console.log(
      `${k.padEnd(5)} opening ${open.reads} reads, ${kb(open.bytes)}; a question median ${median(per[k].map((s) => s.reads))} reads, ${kb(median(per[k].map((s) => s.bytes)))}; most ${Math.max(...per[k].map((s) => s.reads))} reads, ${kb(Math.max(...per[k].map((s) => s.bytes)))}`,
    );
  }
}
