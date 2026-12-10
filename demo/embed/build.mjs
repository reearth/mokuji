// Writes a static-embedding file (PROFILES.md, Candidates) from a
// sentence-transformers StaticEmbedding model: its tokenizer.json, a
// Hugging Face Unigram tokenizer, and its model.safetensors, one F32 matrix,
// a row a piece, with the library's own writer (mokuji/embed).
//
//   node build.mjs <dir> out.mokuji [--dims 256] [--quantization int8] [--block 1]
//
// <dir> holds tokenizer.json and model.safetensors, as they are in the
// model's 0_StaticEmbedding folder.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { writeEmbedding } from "../../js/dist/embed/index.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    dims: { type: "string" },
    quantization: { type: "string", default: "int8" },
    model: { type: "string", default: "hotchpotch/static-embedding-japanese" },
    block: { type: "string", default: "1" },
  },
});
const [dir, outPath] = positionals;
if (!dir || !outPath) {
  console.error("usage: node build.mjs <dir> out.mokuji [--dims N] [--quantization f32|int8] [--block N] [--model NAME]");
  process.exit(2);
}

const tokenizerBytes = readFileSync(`${dir}/tokenizer.json`);
const tensorBytes = readFileSync(`${dir}/model.safetensors`);
const tokenizer = JSON.parse(tokenizerBytes.toString("utf8"));

// safetensors: an 8-byte little-endian header length, the JSON header, then
// the tensors' bytes.
const headerLength = Number(tensorBytes.readBigUInt64LE(0));
const header = JSON.parse(tensorBytes.subarray(8, 8 + headerLength).toString("utf8"));
const names = Object.keys(header).filter((k) => k !== "__metadata__");
if (names.length !== 1) throw new Error(`expected one tensor, found ${names.join(", ")}`);
const tensor = header[names[0]];
if (tensor.dtype !== "F32" || tensor.shape.length !== 2) throw new Error(`expected a 2-D F32 tensor, found ${tensor.dtype} ${tensor.shape}`);
const [rows, width] = tensor.shape;
const [from, to] = tensor.data_offsets;
if (to - from !== rows * width * 4 || 8 + headerLength + to > tensorBytes.length) throw new Error("the tensor's bytes are not its shape's, or not in the file");
const start = 8 + headerLength + from;
// A copy, so that the floats are aligned.
const vectors = new Float32Array(tensorBytes.buffer.slice(tensorBytes.byteOffset + start, tensorBytes.byteOffset + start + rows * width * 4));

const model = tokenizer.model;
if (model?.type !== "Unigram") throw new Error(`the tokenizer's model is ${model?.type}, not Unigram`);
// byte_fallback would split an unknown piece into byte pieces, which the
// profile does not describe.
if (model.byte_fallback) throw new Error("the tokenizer falls back to bytes, which the profile does not hold");

// The normalizers, as a list the profile names; anything else is refused.
const normalizer = tokenizer.normalizer;
const steps = normalizer == null ? [] : normalizer.type === "Sequence" ? normalizer.normalizers : [normalizer];
const NAMES = { Nmt: "nmt", NFKC: "nfkc", Lowercase: "lowercase" };
const normalizers = steps.map((s) => NAMES[s.type] ?? (() => { throw new Error(`a normalizer the profile does not hold: ${s.type}`); })());

const pre = tokenizer.pre_tokenizer;
if (pre?.type !== "Metaspace" || pre.split !== true) throw new Error("the pre-tokenizer is not a splitting Metaspace");
// tokenizers before 0.19 wrote add_prefix_space for prepend_scheme.
if (!["always", "first", "never"].includes(pre.prepend_scheme)) throw new Error("the Metaspace has no prepend_scheme: a tokenizer.json from before tokenizers 0.19");
const metaspace = { replacement: pre.replacement, prepend: pre.prepend_scheme };

// A text's pieces are all of them: truncation or padding would change the
// mean, and the profile holds neither.
if (tokenizer.truncation != null || tokenizer.padding != null) throw new Error("the tokenizer truncates or pads, which the profile does not hold");

// Added tokens are matched before the normalizers, unless `normalized`,
// which the profile does not hold; nor single_word.
const added = tokenizer.added_tokens.map((a) => {
  if (a.normalized || a.single_word) throw new Error(`the added token ${a.content} is normalized or single-word`);
  return { content: a.content, id: a.id, lstrip: a.lstrip, rstrip: a.rstrip };
});

// Every entry of the vocabulary is a piece, the unknown piece's and the
// added tokens' that are in it too: a split may choose `<s>` where the
// normalizers make it, from `＜ｓ＞`, as tokenizers does.
// The scores are JSON.parse's, rounded correctly; serde_json, which
// tokenizers reads them with, may differ in the last bit without its
// float_roundtrip feature. The 10,034 lines in README.md split the same.
const unknownId = model.unk_id;
const pieces = model.vocab.map(([piece, score], id) => ({ piece, id, score }));

const hash = (bytes) => "sha2-256:" + createHash("sha256").update(bytes).digest("hex");
const base = `https://huggingface.co/${values.model}/resolve/main/0_StaticEmbedding`;
const dims = values.dims ? Number(values.dims) : width;
const t0 = performance.now();
const bytes = await writeEmbedding({
  pieces,
  vectors,
  width,
  dims,
  quantization: values.quantization,
  docsPerPayloadBlock: Number(values.block),
  unknownId,
  added,
  normalizers,
  metaspace,
  metadata: {
    sources: [
      { contentHash: hash(tokenizerBytes), uri: `${base}/tokenizer.json` },
      { contentHash: hash(tensorBytes), uri: `${base}/model.safetensors` },
    ],
    license: "MIT",
    attribution: `${values.model} (https://huggingface.co/${values.model})`,
    attrs: { model: values.model },
  },
});
writeFileSync(outPath, bytes);
console.log(
  `${outPath}: ${pieces.length} pieces, ${added.length} added, ${dims} of ${width} dimensions, ${values.quantization}, ${(bytes.length / 1e6).toFixed(1)} MB, ${((performance.now() - t0) / 1000).toFixed(1)} s`,
);
