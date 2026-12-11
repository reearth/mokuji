import assert from "node:assert/strict";
import { test } from "node:test";
import { MokujiBuilder, MokujiIndex, encodeMetadata } from "../dist/index.js";
import { EmbedError, StaticEmbedding, decodePiece, decodeScores, paramsOf, writeEmbedding } from "../dist/embed/index.js";

const SOURCE = { sources: [{ contentHash: "sha2-256:" + "0".repeat(64) }] };

// A Unigram vocabulary small enough to split by hand, with `<unk>` and `<s>`
// pieces as a real one has them.
const VOCAB = [
  ["<unk>", 0], ["<s>", 0], ["</s>", 0], ["▁", -3], ["a", -1], ["b", -1],
  ["ab", -1.5], ["c", -1], ["bc", -2.5], ["▁a", -1], ["d", -1], ["dd", -2],
];
// Thirteen rows: the vocabulary's, and `<s>x`'s, an added token outside it.
const WIDTH = 3;
const row = (i) => [i, -2 * i, 0.5 + i];
const VECTORS = Float32Array.from({ length: 13 * WIDTH }, (_, k) => row(Math.floor(k / WIDTH))[k % WIDTH]);
const ADDED = [
  { content: "<s>", id: 1, lstrip: false, rstrip: true },
  { content: "</s>", id: 2, lstrip: true, rstrip: false },
  { content: "<s>x", id: 12, lstrip: false, rstrip: false },
];

function model(prepend, options = {}) {
  return writeEmbedding({
    pieces: VOCAB.map(([piece, score], id) => ({ piece, id, score })),
    vectors: VECTORS,
    width: WIDTH,
    unknownId: 0,
    added: ADDED,
    normalizers: ["nmt", "nfkc", "lowercase"],
    metaspace: { replacement: "▁", prepend },
    metadata: SOURCE,
    ...options,
  });
}

/** A source over `bytes` that counts its reads. */
function counted(bytes) {
  const source = {
    reads: 0,
    size: bytes.length,
    read(offset, length) {
      source.reads++;
      return bytes.subarray(offset, offset + length);
    },
  };
  return source;
}

// What Hugging Face's tokenizers 0.23 gives for these, with the same
// vocabulary, normalizers, pre-tokenizer and added tokens, and no special
// tokens added: [text, pieces, ids] for each prepend scheme
// (demo/embed/fixture.py). The IDs are as it prints them; an added token's
// piece is its content alone, where tokenizers' has the whitespace it took.
const EXPECTED = {
  always: [
    // lstrip takes a full-width space; a no-break space is NFKC's space.
    ["a　</s> b", ["▁a", "</s>", "▁", "b"], [9, 2, 3, 5]],
    ["<s>　a", ["<s>", "▁a"], [1, 9]],
    // Lowercased a character at a time: σ, not a final ς.
    ["ΑΣ ΣΑ", ["▁", "ασ", "▁", "σα"], [3, 0, 3, 0]],
    // Unknown characters side by side, outside the BMP, are one.
    ["😀😀a", ["▁", "😀😀", "a"], [3, 0, 4]],
    // The rstrip of <s> takes the space the lstrip of </s> would.
    ["<s> </s>", ["<s>", "</s>"], [1, 2]],
    ["abc", ["▁a", "b", "c"], [9, 5, 7]],
    ["dd", ["▁", "dd"], [3, 11]],
    ["x", ["▁", "x"], [3, 0]],
    ["axyb", ["▁a", "xy", "b"], [9, 0, 5]],
    ["ＡＢ", ["▁a", "b"], [9, 5]],
    ["a <s> b </s>c", ["▁a", "▁", "<s>", "▁", "b", "</s>", "▁", "c"], [9, 3, 1, 3, 5, 2, 3, 7]],
    ["<s>xa", ["<s>x", "▁a"], [12, 9]],
    ["a  b", ["▁a", "▁", "▁", "b"], [9, 3, 3, 5]],
    ["\tab\n", ["▁a", "b", "▁"], [9, 5, 3]],
    ["＜ｓ＞", ["▁", "<s>"], [3, 1]],
    ["x＜ｕｎｋ＞y", ["▁", "x<unk>y"], [3, 0]],
    ["", [], []],
    [" ", ["▁"], [3]],
    ["<s>", ["<s>"], [1]],
  ],
  first: [
    ["a <s> b </s>c", ["▁a", "▁", "<s>", "b", "</s>", "c"], [9, 3, 1, 5, 2, 7]],
    ["<s>xa", ["<s>x", "a"], [12, 4]],
    ["abc", ["▁a", "b", "c"], [9, 5, 7]],
  ],
  never: [
    ["a <s> b </s>c", ["a", "▁", "<s>", "b", "</s>", "c"], [4, 3, 1, 5, 2, 7]],
    ["<s>　a", ["<s>", "a"], [1, 4]],
    ["abc", ["ab", "c"], [6, 7]],
    ["dd", ["dd"], [11]],
    ["x", ["x"], [0]],
    ["axyb", ["a", "xy", "b"], [4, 0, 5]],
    ["ＡＢ", ["ab"], [6]],
    ["a  b", ["a", "▁", "▁", "b"], [4, 3, 3, 5]],
    ["\tab\n", ["▁a", "b", "▁"], [9, 5, 3]],
    ["＜ｓ＞", ["<s>"], [1]],
    ["x＜ｕｎｋ＞y", ["x<unk>y"], [0]],
  ],
};

for (const [prepend, cases] of Object.entries(EXPECTED)) {
  test(`a split gives the pieces tokenizers does, prepending ${prepend}`, async () => {
    const e = await StaticEmbedding.open(new Blob([await model(prepend)]));
    for (const [text, pieces, ids] of cases) {
      const tokens = await e.tokenize(text);
      // An added token's piece is its content, without the whitespace it
      // takes, which tokenizers keeps in the piece's text.
      assert.deepEqual(tokens.map((t) => t.piece), pieces, text);
      assert.deepEqual(tokens.map((t) => t.id), ids, text);
      assert.deepEqual(tokens.map((t) => t.unknown), ids.map((id) => id === 0), text);
    }
  });
}

test("a text's vector is the mean of its pieces' rows, and zeros for none", async () => {
  const e = await StaticEmbedding.open(new Blob([await model("always")]));
  const v = await e.embed("abc");
  // ▁a, b, c: rows 9, 5 and 7.
  assert.deepEqual(Array.from(v), [7, -14, 7.5]);
  assert.deepEqual(Array.from(await e.embed("")), [0, 0, 0]);
  // An added token's own row, outside the vocabulary.
  assert.deepEqual(Array.from(await e.embed("<s>x")), row(12));
});

test("dims keeps the first dimensions, and int8 each within half a step", async () => {
  const two = await StaticEmbedding.open(new Blob([await model("always", { dims: 2 })]));
  assert.equal(two.params.dims, 2);
  assert.deepEqual(Array.from(await two.embed("abc")), [7, -14]);

  const int8 = await StaticEmbedding.open(new Blob([await model("always", { quantization: "int8" })]));
  for (const text of ["abc", "dd", "<s>xa", "x"]) {
    const f32 = await (await StaticEmbedding.open(new Blob([await model("always")]))).embed(text);
    const q = await int8.embed(text);
    // Each row scaled by its largest magnitude: at most 2·12 here.
    f32.forEach((x, d) => assert.ok(Math.abs(q[d] - x) <= 24 / 127 / 2 + 1e-6, `${text} ${d}`));
  }
});

test("a text reads its pieces once, and a repeat nothing", async () => {
  // Sixteen documents a block, so that the vectors are one read.
  const source = counted(await model("always", { docsPerPayloadBlock: 16 }));
  const e = await StaticEmbedding.open(source);
  const opened = source.reads;
  await e.embed("abc dd");
  const first = source.reads - opened;
  // The substrings' term blocks in one round, the chosen pieces' vectors in
  // another: a read of each, in a file this small.
  assert.equal(first, 2);
  await e.embed("abc dd");
  await e.embed("dd abc");
  assert.equal(source.reads - opened, first);
});

test("a split reads the vectors of the pieces it chose, and not of those it weighed", async () => {
  // A document a block, and the dictionary held: a text reads vectors alone.
  const bytes = await model("always", { docsPerPayloadBlock: 1 });
  const ranges = [];
  const source = {
    size: bytes.length,
    read: (offset, length) => (ranges.push([offset, length]), bytes.subarray(offset, offset + length)),
  };
  const e = await StaticEmbedding.open(source, { residentDictionary: true });
  ranges.length = 0;
  // ▁a, b, c are chosen; ▁, a, ab and bc are weighed and not.
  await e.embed("abc");
  // An ID and three float32s; and a block's two varints, its count and the
  // payload's length, read with each.
  const vector = 4 + 3 * 4;
  const read = ranges.reduce((n, [, length]) => n + length, 0);
  assert.ok(ranges.length <= 3 && read <= 3 * (vector + 4), `${ranges.length} reads, ${read} bytes`);
  assert.deepEqual((await e.tokenize("abc")).map((t) => t.piece), ["▁a", "b", "c"]);
});

test("texts embedded at once split as one at a time, though what is kept is cleared meanwhile", async () => {
  const bytes = await model("always");
  const alone = await (await StaticEmbedding.open(new Blob([bytes]))).tokenize("abc dd");

  // Reads that take as long as `delay` says when they are asked for.
  let delay = 0;
  const source = {
    size: bytes.length,
    read(offset, length) {
      const wait = delay;
      return new Promise((resolve) => setTimeout(() => resolve(bytes.subarray(offset, offset + length)), wait));
    },
  };
  const e = await StaticEmbedding.open(source);
  // Texts of thousands of characters no piece holds, each looking up more
  // than half the substrings an embedding keeps.
  const long = (from) => Array.from({ length: 25000 }, (_, i) => String.fromCodePoint(from + i)).join("");
  await e.tokenize("abc");
  await e.embed(long(0x4e00));
  // "abc dd" finds abc's substrings kept, and waits for dd's; meanwhile
  // another text clears what is kept. Its split still has abc's.
  delay = 300;
  const together = e.tokenize("abc dd");
  await new Promise((resolve) => setTimeout(resolve, 20)); // its lookups asked for
  delay = 0;
  await e.embed(long(0x10000));
  assert.deepEqual(await together, alone);
});

test("a text that is not well-formed is refused", async () => {
  const e = await StaticEmbedding.open(new Blob([await model("always")]));
  await assert.rejects(e.embed("a\ud800b"), /lone surrogate/);
});

/** A file of the profile with these parameters, documents and terms, as
 * another writer might make it. */
async function custom({ params = {}, docs, terms = [] }) {
  const b = new MokujiBuilder({ docsPerPayloadBlock: 1 });
  const ids = docs.map((d) => b.addDocument(d));
  for (const [term, doc] of terms) b.addPosting(new TextEncoder().encode(term), ids[doc]);
  const profile = { id: "x-static-embedding", params: { pieces: 1, others: 1, dims: 1, "max-length": 1, quantization: "f32", ...params } };
  return MokujiIndex.open(new Blob([await b.finish(encodeMetadata({ ...SOURCE, tokenizerId: "identity", profile }))]));
}

test("a header, scores or terms not in the profile's form are refused", async () => {
  const vector = new Uint8Array(8); // ID 0, one float32 0
  const scores = new Uint8Array(8);
  const header = { normalizers: [], metaspace: { replacement: "▁", prepend: "always" }, unknown: { document: 1, score: -10, piece: null }, added: [] };
  const file = (h, extra = {}) => custom({ docs: [vector, vector, scores, JSON.stringify(h)], terms: [["a", 0]], ...extra });

  // Well formed, it is read.
  assert.deepEqual(Array.from(await new StaticEmbedding(await file(header)).embed("a")), [0]);
  const refused = async (h, pattern, extra) => assert.rejects(new StaticEmbedding(await file(h, extra)).embed("a"), pattern);
  await refused({ ...header, metaspace: { replacement: "▁", prepend: "sometimes" } }, /metaspace/);
  await refused({ ...header, normalizers: ["nfd"] }, /normalizers/);
  await refused({ ...header, unknown: { document: 0, score: -10, piece: null } }, /unknown/);
  await refused({ ...header, unknown: { document: 1, score: -10, piece: 5 } }, /unknown/);
  await refused({ ...header, added: [{ content: "<s>", document: 1, lstrip: false, rstrip: false }] }, /added/);
  await refused({ ...header, unknown: { document: 1, score: Infinity, piece: null } }, /unknown/);
  // Two others, the unknown piece's and an added token's.
  const withAdded = async (a) =>
    new StaticEmbedding(
      await custom({ params: { others: 2 }, docs: [vector, vector, vector, scores, JSON.stringify({ ...header, added: [a] })], terms: [["a", 0]] }),
    );
  const added = { content: "<s>", document: 2, lstrip: false, rstrip: false };
  assert.deepEqual(Array.from(await (await withAdded(added)).embed("<s>")), [0]);
  await assert.rejects((await withAdded({ ...added, document: 1 })).embed("a"), /share a document/);
  await assert.rejects((await withAdded({ ...added, lstrip: 0 })).embed("a"), /added token/);
  await assert.rejects((await withAdded({ ...added, content: " <s>" })).embed("a"), /added token/);
  await assert.rejects((await withAdded({ ...added, content: "\ud83d" })).embed("a"), /added token/);
  await assert.rejects(custom({ params: { "max-length": 65 }, docs: [vector, vector, scores, JSON.stringify(header)], terms: [["a", 0]] }).then((i) => paramsOf(i)), /max-length/);
  await assert.rejects(new StaticEmbedding(await custom({ docs: [vector, vector, scores, "{"], terms: [["a", 0]] })).embed("a"), /not JSON/);
  // A header that is not UTF-8.
  await assert.rejects(new StaticEmbedding(await custom({ docs: [vector, vector, scores, new Uint8Array([0x7b, 0xff, 0x7d])], terms: [["a", 0]] })).embed("a"), /not JSON/);
  // Payload of integers, not bytes: this engine's refusal, not the library's.
  const ints = new MokujiBuilder({ ints: { valuesPerDoc: 1, scaleExponent: 0 } });
  for (let i = 0; i < 4; i++) ints.addDocumentValues([i]);
  ints.addPosting("a", 0, 1);
  const profile = { id: "x-static-embedding", params: { pieces: 1, others: 1, dims: 1, "max-length": 1, quantization: "f32" } };
  const numbers = await MokujiIndex.open(new Blob([await ints.finish(encodeMetadata({ ...SOURCE, tokenizerId: "identity", profile }))]));
  await assert.rejects(new StaticEmbedding(numbers).embed("a"), (e) => e instanceof EmbedError && /integers/.test(e.message));
  await assert.rejects(new StaticEmbedding(await custom({ docs: [vector, vector, new Uint8Array(4), JSON.stringify(header)], terms: [["a", 0]] })).embed("a"), /float64/);
  // A term naming another document than its own.
  await assert.rejects(new StaticEmbedding(await custom({ docs: [vector, vector, scores, JSON.stringify(header)], terms: [["a", 1]] })).embed("a"), /own document/);
  // A document more or less than the parameters say.
  await assert.rejects(custom({ docs: [vector, vector, scores], terms: [["a", 0]] }).then((i) => paramsOf(i)), /documents/);
});

test("a file of another profile, or none, is refused", async () => {
  const b = new MokujiBuilder();
  b.addPosting(new TextEncoder().encode("a"), b.addDocument("x"));
  const index = await MokujiIndex.open(new Blob([await b.finish(encodeMetadata({ ...SOURCE, tokenizerId: "identity" }))]));
  assert.throws(() => paramsOf(index), EmbedError);
  assert.throws(() => new StaticEmbedding(index), /no profile/);
});

test("a payload not in the profile's form is refused", () => {
  assert.throws(() => decodePiece(new Uint8Array(5), 3, "f32"), /length/);
  const nan = new Uint8Array(4 + 12);
  new DataView(nan.buffer).setFloat32(4, NaN, true);
  assert.throws(() => decodePiece(nan, 3, "f32"), /finite/);
  // A payload that is a view into a larger buffer, as a block read is.
  const inside = new Uint8Array(3 + 16).subarray(3);
  new DataView(inside.buffer, inside.byteOffset).setFloat32(4, 1.5, true);
  assert.deepEqual(Array.from(decodePiece(inside, 3, "f32").vector), [1.5, 0, 0]);
  assert.throws(() => decodeScores(new Uint8Array(12), 2), /float64 for each piece/);
  const inf = new Uint8Array(16);
  new DataView(inf.buffer).setFloat64(8, -Infinity, true);
  assert.throws(() => decodeScores(inf, 2), /finite/);
});

test("the writer refuses what the profile cannot hold", async () => {
  const pieces = VOCAB.map(([piece, score], id) => ({ piece, id, score }));
  const base = { pieces, vectors: VECTORS, width: WIDTH, unknownId: 0, added: [], normalizers: [], metaspace: { replacement: "▁", prepend: "always" }, metadata: SOURCE };
  const refused = async (change, pattern) => assert.rejects(writeEmbedding({ ...base, ...change }), pattern);
  await refused({ pieces: [...pieces, { piece: "a", id: 12, score: 0 }] }, /two pieces have one text/);
  await refused({ pieces: [...pieces, { piece: "e", id: 4, score: 0 }] }, /two pieces have one ID/);
  await refused({ pieces: [...pieces, { piece: "e", id: 13, score: 0 }] }, /not a row/);
  await refused({ pieces: [...pieces, { piece: "e", id: 12, score: NaN }] }, /finite/);
  await refused({ dims: 4 }, /dims/);
  await refused({ vectors: VECTORS.subarray(1) }, /rows of the width/);
  await refused({ normalizers: ["nfd"] }, /normalizer/);
  await refused({ metaspace: { replacement: "▁▁", prepend: "always" } }, /metaspace/);
  await refused({ quantization: "int4" }, /quantization/);
  await refused({ added: [ADDED[0], { ...ADDED[1], content: "<s>" }] }, /two added tokens have one text/);
  // Whitespace as the reader takes it (Rust's): U+0085 is, U+FEFF is not.
  await refused({ added: [ADDED[0], { ...ADDED[1], content: "\u0085x" }] }, /starts with whitespace/);
  await writeEmbedding({ ...base, added: [ADDED[0], { ...ADDED[1], content: "\ufeffx" }] });
  await refused({ added: [ADDED[0], { ...ADDED[1], id: 1 }] }, /two added tokens have one ID/);
});

test("the writer checks vectors as float32 stores them, as the reader does", async () => {
  const pieces = VOCAB.map(([piece, score], id) => ({ piece, id, score }));
  // Never prepended, so that "a" is the piece "a", ID 4.
  const base = { pieces, width: WIDTH, unknownId: 0, added: [], normalizers: [], metaspace: { replacement: "▁", prepend: "never" }, metadata: SOURCE };
  const withRow = (r) => [...VECTORS.subarray(0, 4 * WIDTH), ...r, ...VECTORS.subarray(5 * WIDTH)];
  const refused = async (r, quantization, pattern) => assert.rejects(writeEmbedding({ ...base, vectors: withRow(r), quantization }), pattern);
  // Finite in float64, infinite in float32.
  await refused([1e39, 0, 0], "f32", /not finite in float32/);
  await refused([NaN, 0, 0], "int8", /not finite/);
  // A largest magnitude of 1e41 makes a scale past float32's range; one of
  // 1e40 a finite scale that, times 127 as the reader multiplies it, is
  // not; one of 1e-44 a scale that rounds to zero, and the row would read
  // as zeros.
  await refused([1e41, 0, 0], "int8", /scale/);
  await refused([1e40, 0, 0], "int8", /scale/);
  await refused([1e-44, 0, 0], "int8", /scale/);

  // A row of zeros is written, and reads as zeros.
  const e = await StaticEmbedding.open(new Blob([await writeEmbedding({ ...base, vectors: withRow([0, 0, 0]), quantization: "int8" })]));
  assert.deepEqual(Array.from(await e.embed("a")), [0, 0, 0]);
  // A subnormal scale, rounded down in float32, puts the largest at 128:
  // stored as 127, not wrapped to -128.
  const most = 1.8e-43;
  const tiny = await StaticEmbedding.open(new Blob([await writeEmbedding({ ...base, vectors: withRow([-most, 0, most]), quantization: "int8" })]));
  const step = Math.fround(127 * Math.fround(most / 127));
  assert.deepEqual(Array.from(await tiny.embed("a")), [-step, 0, step]);
});
