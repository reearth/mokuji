// The writer is held to the fixtures, not the other way round.
//
// The raw fixtures were built by conformance/fixtures/build_fixtures.py, an
// independent implementation written from SPEC.md, and the Rust writer
// reproduces them byte for byte. If this writer does too, they agree on the
// layout down to the last varint. Run with `npm test` in js/; it tests the
// built dist/.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";

import {
  BuildError,
  MokujiBuilder,
  MokujiCollection,
  MokujiIndex,
  SECTION_PAYLOAD,
  encodeCbor,
  encodeMetadata,
  lookupPrefix,
  split,
  writeParams,
} from "../dist/index.js";

const FIXTURES = fileURLToPath(new URL("../../conformance/fixtures/", import.meta.url));
const encoder = new TextEncoder();

/** A source that says the file's length, as a Blob does and as Go's Sizer and Python's `size` do. */
const bytesSource = (bytes) => ({ size: bytes.length, read: (offset, length) => bytes.subarray(offset, offset + length) });
/** A source that cannot say it, as a URL cannot before it answers. */
const unsizedSource = (bytes) => ({ read: (offset, length) => bytes.subarray(offset, offset + length) });
const open = (bytes) => MokujiIndex.open(bytesSource(bytes));
const fixture = async (name) => new Uint8Array(await readFile(`${FIXTURES}${name}.mokuji`));

/** A fixture's metadata section, verbatim, so a comparison of layouts is not one of CBOR. */
async function metaOf(file) {
  const meta = (await open(file)).sections.get(0x0001);
  return file.subarray(meta.offset, meta.offset + meta.length);
}

async function corpus(name) {
  const text = await readFile(`${FIXTURES}${name}.corpus.txt`, "utf8");
  return text
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => {
      const tab = line.indexOf("\t");
      return [line.slice(0, tab), line.slice(tab + 1)];
    });
}

function compareBytes(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/** Postings in the order a builder takes them: terms by UTF-8 bytes, documents ascending, with places. */
function invert(texts, tokenizer) {
  const places = new Map();
  texts.forEach((text, doc) => {
    split(tokenizer, text).forEach((token, at) => {
      if (!places.has(token)) places.set(token, new Map());
      const byDoc = places.get(token);
      if (!byDoc.has(doc)) byDoc.set(doc, []);
      byDoc.get(doc).push(at);
    });
  });
  return [...places]
    .map(([term, byDoc]) => [term, [...byDoc].sort((a, b) => a[0] - b[0])])
    .sort((a, b) => compareBytes(encoder.encode(a[0]), encoder.encode(b[0])));
}

async function buildTiny(meta, compress, more = {}) {
  const builder = new MokujiBuilder({
    termsPerBlock: 2,
    docsPerPayloadBlock: 2,
    positions: true,
    docLengths: true,
    compress,
    ...more,
  });
  const rows = await corpus("tiny");
  for (const [, payload] of rows) builder.addDocument(payload);
  for (const [term, docs] of invert(rows.map(([text]) => text), "space-split")) {
    for (const [doc, places] of docs) builder.addPostingAt(term, doc, places);
  }
  return builder.finish(meta);
}

const parseValues = (text, decimals) =>
  text.split(",").map((value) => {
    const [whole, fraction = ""] = value.trim().split(".");
    return BigInt(whole + (fraction + "0".repeat(decimals)).slice(0, decimals));
  });

async function buildDict(meta, compress) {
  const builder = new MokujiBuilder({
    termsPerBlock: 2,
    docsPerPayloadBlock: 2,
    ints: { valuesPerDoc: 2, scaleExponent: -6 },
    compress,
  });
  const rows = await corpus("dict");
  for (const [, payload] of rows) builder.addDocumentValues(parseValues(payload, 6));
  // The corpus is already in term order, which is what lets every term's
  // postings be implied.
  rows.forEach(([term], doc) => builder.addPosting(term, doc, 1));
  builder.addColumn({ name: "importance", scaleExponent: 0, values: [40, 90, 85, 70, 60] });
  return builder.finish(meta);
}

async function buildNames(name, meta, compress) {
  const builder = new MokujiBuilder({
    termsPerBlock: 2,
    docsPerPayloadBlock: 2,
    compress,
    completions: { minTerms: 2, docsPerEntry: 2 },
    // As the fixture builder writes `names`: every run stored.
    inlinePostings: 0,
  });
  const rows = await corpus(name);
  for (const [, payload] of rows) builder.addDocument(payload);
  for (const [term, docs] of invert(rows.map(([text]) => text), "name-list")) {
    for (const [doc, places] of docs) builder.addPosting(term, doc, places.length);
  }
  return builder.finish(meta);
}

/** As the fixture builder writes the file bound to `names`; its metadata states the binding. */
async function buildCompanion(meta, compress) {
  const builder = new MokujiBuilder({ termsPerBlock: 2, docsPerPayloadBlock: 2, compress });
  const rows = await corpus("names-companion");
  for (const [, payload] of rows) builder.addDocument(payload);
  for (const [term, docs] of invert(rows.map(([text]) => text), "space-split")) {
    for (const [doc, places] of docs) builder.addPosting(term, doc, places.length);
  }
  return builder.finish(meta);
}

const BUILDS = {
  tiny: buildTiny,
  // `tiny` with a document a block and its payload offsets in chunks of three
  // blocks (SPEC.md §5.5.1a), which this writer writes when told to chunk
  // past zero blocks.
  "tiny-chunked": (meta, compress) =>
    buildTiny(meta, compress, { docsPerPayloadBlock: 1, chunkPayloadOffsetsAbove: 0, blocksPerOffsetChunk: 3 }),
  dict: buildDict,
  names: (meta, compress) => buildNames("names", meta, compress),
  "names-delta": (meta, compress) => buildNames("names-delta", meta, compress),
  "names-companion": buildCompanion,
};

test("reproduces the raw fixtures byte for byte", async () => {
  for (const [name, build] of Object.entries(BUILDS)) {
    const expected = await fixture(name);
    const meta = await metaOf(expected);
    assert.deepEqual(await build(meta, false), expected, name);
    // And again: one input, one file.
    assert.deepEqual(await build(meta, false), expected, name);
  }
});

test("metadata encodes as the fixtures' does", async () => {
  // Canonical CBOR has one encoding for one value.
  for (const name of Object.keys(BUILDS)) {
    const file = await fixture(name);
    const index = await open(file);
    const encoded = encodeMetadata({
      generation: index.meta.generation,
      sources: index.sources,
      generatorName: index.meta.generator.name,
      generatorVersion: index.meta.generator.version,
      generatorParams: index.meta.generator.params,
      tokenizerId: index.tokenizerId,
      tokenizerParams: index.meta.tokenizer.params,
      profile: index.profile,
      attrs: index.meta.attrs ?? null,
      license: index.license,
      attribution: index.attribution,
    });
    assert.deepEqual(encoded, await metaOf(file), name);
  }
});

test("canonical CBOR", () => {
  const hex = (bytes) => Buffer.from(bytes).toString("hex");
  assert.equal(hex(encodeCbor(0)), "00");
  assert.equal(hex(encodeCbor(24)), "1818");
  assert.equal(hex(encodeCbor(256)), "190100");
  assert.equal(hex(encodeCbor(2 ** 32)), "1b0000000100000000");
  assert.equal(hex(encodeCbor("a")), "6161");
  assert.equal(hex(encodeCbor([1, "b"])), "82016162");
  // Keys sorted by their encoding: shorter first, then bytewise.
  assert.equal(hex(encodeCbor({ bb: 1, c: 2, a: 3 })), "a361610361630262626201");
  for (const bad of [-1, 1.5, null, new Date(0)]) assert.throws(() => encodeCbor(bad));
});

/** Answers to the questions the readers' tests ask, about one file. */
async function answers(file) {
  const index = await open(file);
  const out = [];
  for (const prefix of ["", "b", "bl", "black", "c", "t", "tokyo", "東", "東京都千代田区丸の内", "x"]) {
    index.coalesce = false;
    index.resetStats();
    const lookup = await index.lookup(prefix, 100);
    const done = await index.complete(prefix, 3);
    out.push([prefix, lookup.results, done.docs, done.payloads, done.fromTable, index.stats.requests]);
  }
  const found = await index.search("tokyo chuo", { any: true });
  out.push(found.results.map((r) => [r.doc, r.payload]));
  return out;
}

test("compressed files answer as the fixtures they rebuild do", async () => {
  for (const [name, build] of Object.entries(BUILDS)) {
    const raw = await fixture(name);
    const compressed = await build(await metaOf(raw), true);
    // The same answers, at the same number of reads; only the bytes differ.
    assert.deepEqual(await answers(compressed), await answers(raw), name);
  }
  // Where nothing shrinks, as in names-delta, a compressed file is the raw
  // one; but the term index of dict shrinks under any compressor, or nothing
  // above was about deflate.
  const dict = await buildDict(await metaOf(await fixture("dict")), true);
  assert.equal((await open(dict)).sections.get(0x0010).codec, 1);
});

test("an application's section reads back as written, raw or deflated", async () => {
  const builder = new MokujiBuilder();
  builder.addPosting("a", builder.addDocument("x"));
  const data = new Uint8Array(4096).map((_, i) => (i * 7) % 13);
  builder.addSection(0x8000, new Uint8Array(0)); // before 0x8001, which stays last
  builder.addSection(0x8001, data);
  const file = await builder.finish(encodeMetadata({ sources: [], tokenizerId: "identity" }));
  const index = await open(file);
  const before = index.stats.requests;
  assert.deepEqual(await index.applicationSection(0x8001), data);
  assert.equal(index.stats.requests - before, 1);
  assert.equal(await index.applicationSection(0x8002), null);
  // An empty section reads nothing.
  const empty = index.stats.requests;
  assert.deepEqual(await index.applicationSection(0x8000), new Uint8Array(0));
  assert.equal(index.stats.requests, empty);
  await assert.rejects(index.applicationSection(SECTION_PAYLOAD), /not an application's/);
  await assert.rejects(index.applicationSection(0x10000), /not an application's/);
  // From a source that hands back Node Buffers, still a copy of its own at
  // offset 0, which a caller may view as wider numbers.
  const whole = Buffer.from(file);
  const fromBuffers = await MokujiIndex.open({ size: whole.length, read: (at, n) => whole.subarray(at, at + n) });
  const own = await fromBuffers.applicationSection(0x8001);
  assert.deepEqual(new Uint8Array(own), data);
  assert.equal(own.byteOffset, 0);
  assert.equal(own.buffer.byteLength, data.length);

  // The same section deflated, as a writer may store it (SPEC.md §5.6): the
  // writer places it last, so it can be replaced in place.
  const { offset, length } = index.sections.get(0x8001);
  assert.equal(offset + length, file.length);
  const packed = deflateRawSync(data);
  const unit = new Uint8Array([0x80, 0x20, ...packed]); // varint 4096, then the stream
  const patched = new Uint8Array(offset + unit.length);
  patched.set(file.subarray(0, offset));
  patched.set(unit, offset);
  const table = new DataView(patched.buffer, Number(new DataView(file.buffer, file.byteOffset).getBigUint64(32, true)));
  for (let i = 0; i < index.sections.size; i++) {
    // The empty one deflated too: no unit to decode, and nothing read.
    if (table.getUint16(i * 24, true) === 0x8000) table.setUint8(i * 24 + 2, 1);
    if (table.getUint16(i * 24, true) !== 0x8001) continue;
    table.setUint8(i * 24 + 2, 1);
    table.setBigUint64(i * 24 + 16, BigInt(unit.length), true);
  }
  const reopened = await open(patched);
  assert.deepEqual(await reopened.applicationSection(0x8001), data);
  const before2 = reopened.stats.requests;
  assert.deepEqual(await reopened.applicationSection(0x8000), new Uint8Array(0));
  assert.equal(reopened.stats.requests, before2);
  // A section said to run past the end refuses the file, where its length is
  // known, as every reader refuses it.
  const long = patched.slice();
  const last = (index.sections.size - 1) * 24; // 0x8001, the highest identifier
  new DataView(long.buffer, table.byteOffset).setBigUint64(last + 16, BigInt(unit.length + 1), true);
  await assert.rejects(MokujiIndex.open(new Blob([long])), /past the end/);
  // Entries out of order refuse the file, as every reader refuses it.
  const swapped = file.slice();
  const at = Number(new DataView(file.buffer, file.byteOffset).getBigUint64(32, true));
  swapped.set(file.subarray(at + 24, at + 48), at);
  swapped.set(file.subarray(at, at + 24), at + 24);
  await assert.rejects(open(swapped), /out of order/);
});

test("rejects what is out of order", async () => {
  const builder = new MokujiBuilder();
  builder.addDocument("a");
  builder.addDocument("b");
  builder.addPosting("tokyo", 1);
  assert.throws(() => builder.addPosting("tokyo", 0));
  assert.throws(() => builder.addPosting("osaka", 0));
  assert.throws(() => builder.addPosting("zz", 7));
  assert.throws(() => builder.addPosting("zz", 0, 0));
  assert.throws(() => builder.addPostingAt("zz", 0, [2, 1]));
  assert.throws(() => builder.addSection(0x0040, new Uint8Array()));
  assert.throws(() => builder.addDocumentValues([1]));
  // Terms ascend by UTF-8 bytes: U+FF5E sorts after U+1F600 as UTF-16 does
  // not.
  const bytewise = new MokujiBuilder();
  bytewise.addDocument("a");
  bytewise.addPosting("～", 0);
  bytewise.addPosting("😀", 0);
  await assert.rejects(new MokujiBuilder().finish(new Uint8Array()));
  assert.throws(() => new MokujiBuilder({ termsPerBlock: 0 }));
  assert.throws(() => new MokujiBuilder({ positions: true, hasFreqs: false }));
  assert.throws(() => new MokujiBuilder({ completions: { docsPerEntry: 1 } }));
  assert.throws(() => new MokujiBuilder({ blocksPerOffsetChunk: 1.5 }));
  // Chunks of no blocks are refused whether or not the build would chunk.
  assert.throws(() => new MokujiBuilder({ chunkPayloadOffsetsAbove: 0, blocksPerOffsetChunk: 0 }));
  assert.throws(() => new MokujiBuilder({ chunkPayloadOffsetsAbove: 1, blocksPerOffsetChunk: 0 }));
  assert.throws(() => new MokujiBuilder({ chunkPayloadOffsetsAbove: -1 }));
  assert.throws(() => new MokujiBuilder({ chunkPayloadOffsetsAbove: 0.5 }));
  new MokujiBuilder({ chunkPayloadOffsetsAbove: Infinity });
});

test("a source entry that is not a map makes boundTo throw", async () => {
  // SPEC.md §6 makes every source entry a map; one that is not is a
  // malformed entry, and SPEC.md §6.1 makes the answer an error.
  const builder = new MokujiBuilder({ compress: false });
  builder.addDocument("a");
  builder.addPosting("a", 0);
  const meta = encodeCbor({ generation: 1, source: ["names.mokuji"], tokenizer: { id: "identity", params: {} } });
  const companion = await open(await builder.finish(meta));
  const names = await open(new Uint8Array(await readFile(`${FIXTURES}names.mokuji`)));
  assert.throws(() => companion.boundTo(names), /not a map/);
});

test("a profile is written as the metadata's own key, and one without its id or params map is refused", async () => {
  const profile = { id: "geohash-cover", params: { precisions: [5, 6], geometry: "delta-int-1e5" } };
  const build = (meta) => {
    const builder = new MokujiBuilder({ compress: false });
    builder.addDocument("a");
    builder.addPosting("a", 0);
    return builder.finish(meta);
  };
  const index = await open(await build(encodeMetadata({ sources: [], tokenizerId: "identity", profile })));
  assert.deepEqual(index.profile, profile);
  assert.deepEqual(index.meta.profile, profile);
  assert.equal(index.attrs, null);
  assert.equal((await open(await build(encodeMetadata({ sources: [], tokenizerId: "identity" })))).profile, null);

  // Refused before anything is built, as a reader would refuse the file.
  for (const bad of [{ params: {} }, { id: 1, params: {} }, { id: "", params: {} }, { id: "x-a" }, { id: "x-a", params: [] }, { id: "x-a", params: "p" }]) {
    assert.throws(() => encodeMetadata({ sources: [], tokenizerId: "identity", profile: bad }), /profile/, JSON.stringify(bad));
  }
  // And a reader refuses such a file, written by hand.
  const base = { generation: 1, source: [], generator: { name: "t", version: "0", params: {} }, tokenizer: { id: "identity", params: {} } };
  await assert.rejects(open(await build(encodeCbor({ ...base, profile: { params: {} } }))), /metadata profile has no id/);
  await assert.rejects(open(await build(encodeCbor({ ...base, profile: { id: "x-a", params: [] } }))), /metadata profile has no params map/);
  // One this reader does not know is read past.
  assert.equal((await open(await build(encodeCbor({ ...base, profile: { id: "x-a", params: {} } })))).profile.id, "x-a");
});

test("integers past 2^53 are written exactly", async () => {
  const builder = new MokujiBuilder({ ints: { valuesPerDoc: 1, scaleExponent: 0 }, compress: false });
  const values = [2n ** 63n - 1n, -(2n ** 63n), 0n];
  values.forEach((v) => builder.addDocumentValues([v]));
  values.forEach((_, doc) => builder.addPosting(`k${doc}`, doc, 1));
  const file = await builder.finish(encodeMetadata({ sources: [], tokenizerId: "identity" }));
  // The reader says them exactly, each sum wrapped at 64 bits as the
  // difference was (SPEC.md §5.5.3).
  assert.deepEqual(await (await open(file)).payloadSpan([0, 1, 2]), values.map(String));
  // And by hand: the block is a count, then each value's difference from the
  // one before, zigzagged.
  const payload = (await open(file)).sections.get(0x0030);
  let at = payload.offset;
  const varint = () => {
    let v = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const b = file[at++];
      v |= BigInt(b & 0x7f) << shift;
      if (b < 0x80) return v;
    }
  };
  assert.equal(varint(), 3n);
  let value = 0n;
  const read = [];
  for (let i = 0; i < 3; i++) {
    const z = varint();
    value = BigInt.asIntN(64, (i === 0 ? 0n : value) + ((z >> 1n) ^ -(z & 1n)));
    read.push(value);
  }
  assert.deepEqual(read, values);
  assert.throws(() => new MokujiBuilder({ ints: { valuesPerDoc: 1, scaleExponent: 0 } }).addDocumentValues([2 ** 60]));
});

test("a column holds what this library's reader can hold exactly, -2^52 to 2^52 - 1", async () => {
  // Zigzagged, these are the largest values below 2^53.
  const edge = [-(2 ** 52), 2 ** 52 - 1];
  for (const value of [2 ** 52, -(2 ** 52) - 1, 2n ** 63n - 1n, -(2n ** 63n)]) {
    assert.throws(
      () => new MokujiBuilder().addColumn({ name: "n", scaleExponent: 0, values: [value] }),
      (error) => error instanceof BuildError && error.message.includes("2^52"),
      String(value),
    );
  }
  const builder = new MokujiBuilder();
  edge.forEach((_, doc) => builder.addDocument(`d${doc}`));
  edge.forEach((_, doc) => builder.addPosting(`k${doc}`, doc));
  builder.addColumn({ name: "n", scaleExponent: 0, values: edge });
  const index = await open(await builder.finish(encodeMetadata({ sources: [], tokenizerId: "identity" })));
  assert.deepEqual(index.column("n").values, edge);
});

test("random corpora read back as they were written", async () => {
  // Every combination of options that changes the layout, read back: every
  // term finds exactly the documents, payloads and positions it was given,
  // and a completion answers as walking the dictionary would.
  let seed = 1;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const int = (lo, hi) => lo + Math.floor(random() * (hi - lo + 1));
  const words = ["a", "ab", "abc", "b", "東京", "東京都", "tokyo", "z", "zz", "丸の内"];
  for (let round = 0; round < 40; round++) {
    const texts = Array.from({ length: int(1, 40) }, () =>
      Array.from({ length: int(1, 5) }, () => words[int(0, words.length - 1)]).join(" "),
    );
    const options = {
      termsPerBlock: int(1, 4),
      docsPerPayloadBlock: int(1, 5),
      positions: random() < 0.5,
      docLengths: random() < 0.5,
      compress: random() < 0.5,
      inlinePostings: int(0, 9),
      completions: random() < 0.5 ? { minTerms: int(1, 3), docsPerEntry: int(1, 3) } : null,
      // Payload offsets resident, or in chunks of one block or more, the last
      // chunk often shorter (SPEC.md §5.5.1a).
      ...(random() < 0.5 ? { chunkPayloadOffsetsAbove: 0, blocksPerOffsetChunk: int(1, 3) } : {}),
    };
    const builder = new MokujiBuilder(options);
    texts.forEach((_, i) => builder.addDocument(`doc ${i}`));
    const inverted = invert(texts, "space-split");
    for (const [term, docs] of inverted) for (const [doc, places] of docs) builder.addPostingAt(term, doc, places);
    const meta = encodeMetadata({ sources: [], generatorParams: writeParams(options), tokenizerId: "space-split" });
    const index = await open(await builder.finish(meta));
    for (const [term, docs] of inverted) {
      const entry = await index.exact(term);
      const [postings] = await index.postingsSpan([entry]);
      assert.deepEqual(postings.docs, docs.map(([d]) => d), `${round} ${term}`);
      assert.deepEqual(postings.freqs, docs.map(([, p]) => p.length));
      assert.deepEqual(await index.payloadSpan(postings.docs), docs.map(([d]) => `doc ${d}`));
      if (options.positions) assert.deepEqual(await index.positions(entry, postings), docs.map(([, p]) => p));
    }
    for (const prefix of ["a", "東", "z", "q"]) {
      const p = encoder.encode(prefix);
      const want = [
        ...new Set(
          inverted
            .filter(([term]) => compareBytes(encoder.encode(term).subarray(0, p.length), p) === 0)
            .flatMap(([, docs]) => docs.map(([d]) => d)),
        ),
      ].sort((a, b) => a - b);
      assert.deepEqual((await index.complete(prefix, 2)).docs, want.slice(0, 2), `${round} ${prefix}`);
    }
  }
});

/**
 * A file of `docs` documents, one to a payload block, so that its payload
 * offsets, which are resident, take 8 bytes a document; or with them in
 * chunks as `chunks` says.
 */
async function oneDocumentABlock(docs, chunks = { chunkPayloadOffsetsAbove: Infinity }) {
  // Raw: a million blocks deflated one by one would make this slow for nothing it asks about.
  const builder = new MokujiBuilder({ docsPerPayloadBlock: 1, compress: false, ...chunks });
  for (let doc = 0; doc < docs; doc++) builder.addDocument(String(doc));
  for (let doc = 0; doc < docs; doc++) builder.addPosting("all", doc);
  return builder.finish(encodeMetadata({ sources: [], tokenizerId: "identity" }));
}


test("a resident set that fits the opening read costs that read alone", async () => {
  // 12 KB of payload offsets, within the 16 KiB a reader asks for first of a
  // file whose length it knows.
  const small = await MokujiIndex.open(bytesSource(await oneDocumentABlock(1_500)));
  assert.equal(small.stats.requests, 1);
  // 160 KB, within the 256 KiB it asks for first of a file whose length it
  // does not know, as from a source that does not say it.
  const unsized = await MokujiIndex.open(unsizedSource(await oneDocumentABlock(20_000)));
  assert.equal(unsized.stats.requests, 1);
});

test("the opening read is a 256th of a file whose length is known", async () => {
  // A file of 8 MiB, the end of it zeros past its sections: the first read
  // asks for 32 KiB of it, between the floor of 16 KiB and the cap of 256 KiB.
  const bytes = new Uint8Array(8 * 1024 * 1024);
  bytes.set(await oneDocumentABlock(1_500));
  const asked = [];
  const source = {
    size: bytes.length,
    read: (offset, length) => (asked.push(length), bytes.subarray(offset, offset + length)),
  };
  await MokujiIndex.open(source);
  assert.equal(asked[0], 32 * 1024);
});

test("a resident set past the opening read of its file costs one read more", async () => {
  // 160 KB of payload offsets in a file of 290 KB: the opening read is a 256th
  // of a file whose length is known, at least 16 KiB, so this is the rare file
  // whose resident set is most of it.
  const index = await MokujiIndex.open(bytesSource(await oneDocumentABlock(20_000)));
  assert.equal(index.stats.requests, 2);
  // A Blob says its length too.
  const blob = await MokujiIndex.open(new Blob([await oneDocumentABlock(20_000)]));
  assert.equal(blob.stats.requests, 2);
});

test("a length the caller expects sizes the opening read of a source that cannot say it", async () => {
  // A file of 290 KB, from a source that does not say its length, as a URL
  // cannot before it answers: 256 KiB of it at first, or 16 KiB of it, a
  // 256th of the file being less, when the caller says how long to expect it
  // to be, as a manifest does.
  const bytes = await oneDocumentABlock(20_000);
  const asked = [];
  const watched = { read: (offset, length) => (asked.push(length), bytes.subarray(offset, offset + length)) };
  await MokujiIndex.open(watched, { expectedLength: bytes.length });
  assert.equal(asked[0], 16 * 1024);
  // One shorter than a header is no length a file could have, and is ignored.
  asked.length = 0;
  await MokujiIndex.open(watched, { expectedLength: 10 });
  assert.equal(asked[0], 256 * 1024);
});

test("a short opening read is the whole file only where the source says the file ends there", async () => {
  // SPEC.md §8: partial data would be indistinguishable from a file cut
  // short, which the Rust reader refuses to open; so does every other.
  const bytes = await oneDocumentABlock(50);
  await assert.rejects(MokujiIndex.open(unsizedSource(bytes)), /cannot say how long the file is/);
  // A source that learns the length from its first answer may say it then.
  const learns = { size: undefined, read: (offset, length) => ((learns.size = bytes.length), bytes.subarray(offset, offset + length)) };
  assert.equal((await MokujiIndex.open(learns)).fileLength, bytes.length);
  // One that says another length than it reads is refused.
  const cut = { size: bytes.length, read: (offset, length) => bytes.subarray(offset, Math.min(offset + length, bytes.length - 1)) };
  await assert.rejects(MokujiIndex.open(cut), /of a file of/);
});

const oneSegment = (bytes, length) => ({
  mokuji_manifest: "0.1",
  generation: 1,
  segments: [
    {
      path: "a.mokuji",
      content_hash: "sha2-256:" + createHash("sha256").update(bytes).digest("hex"),
      length,
    },
  ],
});

test("a collection sizes a URL segment's opening read to the length its manifest says", async () => {
  const bytes = await oneDocumentABlock(1_500);
  const served = [];
  const fakeFetch = async (url, init) => {
    const [, first, last] = init.headers.Range.match(/bytes=(\d+)-(\d+)/);
    const end = Math.min(Number(last) + 1, bytes.length);
    served.push(end - Number(first));
    return new Response(bytes.slice(Number(first), end), {
      status: 206,
      headers: { "Content-Range": `bytes ${first}-${end - 1}/${bytes.length}` },
    });
  };
  const url = "https://example.invalid/a.mokuji";
  const collection = await MokujiCollection.open(oneSegment(bytes, bytes.length), () => url, { fetch: fakeFetch });
  assert.deepEqual(served, [16 * 1024]);
  assert.equal(collection.segments[0].fileLength, bytes.length);
  // The URL says its length in its answer, so a manifest that says another
  // is caught all the same.
  await assert.rejects(
    MokujiCollection.open(oneSegment(bytes, bytes.length - 1), () => url, { fetch: fakeFetch }),
    /not the/,
  );
});

test("a collection refuses a URL that does not say its length, which its manifest cannot be checked against", async () => {
  // MANIFEST.md §2: a segment of another length is refused, so one whose
  // length nothing says is refused too, rather than taken on trust.
  const bytes = await oneDocumentABlock(50);
  assert.ok(bytes.length < 16 * 1024);
  const fakeFetch = async (url, init) => {
    const [, first, last] = init.headers.Range.match(/bytes=(\d+)-(\d+)/);
    const end = Math.min(Number(last) + 1, bytes.length);
    return new Response(bytes.slice(Number(first), end), {
      status: 206,
      headers: { "Content-Range": `bytes ${first}-${end - 1}/*` },
    });
  };
  const url = "https://example.invalid/a.mokuji";
  await assert.rejects(
    MokujiCollection.open(oneSegment(bytes, bytes.length), () => url, { fetch: fakeFetch }),
    /its source does not say its length/,
  );
  // Asked for more than there is, it answers short, and nothing says the
  // file ends there.
  await assert.rejects(MokujiIndex.open(url, { fetch: fakeFetch }), /cannot say how long the file is/);
});

test("a server that answers a small file whole, status 200, says its length by it", async () => {
  // SPEC.md §8 refuses a short read taken on its own word; a whole body is
  // the server's word for where the file ends, so a small file still opens.
  const bytes = await oneDocumentABlock(50);
  const whole = async () => new Response(bytes.slice(), { status: 200 });
  const index = await MokujiIndex.open("https://example.invalid/a.mokuji", { fetch: whole });
  assert.equal(index.fileLength, bytes.length);
  const url = "https://example.invalid/a.mokuji";
  const collection = await MokujiCollection.open(oneSegment(bytes, bytes.length), () => url, { fetch: whole });
  assert.equal(collection.segments[0].fileLength, bytes.length);
  await assert.rejects(
    MokujiCollection.open(oneSegment(bytes, bytes.length - 1), () => url, { fetch: whole }),
    /ignored the Range header/,
  );
  // More than was asked is a server that ignored the range.
  const large = await oneDocumentABlock(20_000);
  await assert.rejects(
    MokujiIndex.open(url, { fetch: async () => new Response(large.slice(), { status: 200 }) }),
    /ignored the Range header/,
  );
});

test("a range answered from another offset is refused, however many bytes it holds", async () => {
  const bytes = await oneDocumentABlock(20_000);
  const shifted = async (url, init) => {
    const [, first, last] = init.headers.Range.match(/bytes=(\d+)-(\d+)/);
    const from = Number(first) === 0 ? 0 : Number(first) + 1;
    const end = Math.min(from + Number(last) - Number(first) + 1, bytes.length);
    return new Response(bytes.slice(from, end), {
      status: 206,
      headers: { "Content-Range": `bytes ${from}-${end - 1}/${bytes.length}` },
    });
  };
  // The opening read starts where it was asked to; the first read past it,
  // the dictionary block of `all`, does not.
  const index = await MokujiIndex.open("https://example.invalid/a.mokuji", { fetch: shifted });
  await assert.rejects(index.search("all"), /answered bytes/);
});

test("a collection checks a source against its manifest only where the source says its length", async () => {
  const bytes = await oneDocumentABlock(1_500);
  const collection = await MokujiCollection.open(oneSegment(bytes, bytes.length), () => bytesSource(bytes));
  assert.deepEqual(collection.segments[0].stats, { requests: 1, bytes: 16 * 1024 });
  await assert.rejects(
    MokujiCollection.open(oneSegment(bytes, bytes.length - 1), () => bytesSource(bytes)),
    /not the/,
  );
  // One that cannot say it is refused, whatever it reads.
  const large = await oneDocumentABlock(20_000);
  await assert.rejects(
    MokujiCollection.open(oneSegment(large, large.length), () => unsizedSource(large)),
    /its source does not say its length/,
  );
});

// Its other side, a dictionary inside a sized opening read of a file larger
// than it, is not built here: the writers put the term blocks after the
// postings, so it takes a file of few postings and a large payload.
test("a resident dictionary past what opening read costs one read more", async () => {
  // The 290 KB file again: opening reads its first 16 KiB and then the rest of
  // its offsets, and the dictionary lies past both, after the postings.
  const bytes = await oneDocumentABlock(20_000);
  const plain = await MokujiIndex.open(bytesSource(bytes));
  const held = await MokujiIndex.open(bytesSource(bytes), { residentDictionary: true });
  assert.equal(plain.stats.requests, 2);
  assert.equal(held.stats.requests, 3);
});

test("payloadBytes is opaque payload as stored, where payloadSpan decodes it as text", async () => {
  // Bytes that are not UTF-8: text would turn them into replacement characters.
  const stored = [new Uint8Array([0xff, 0x00, 0xc3]), new Uint8Array([0x80])];
  const builder = new MokujiBuilder();
  stored.forEach((bytes) => builder.addDocument(bytes));
  ["a", "b"].forEach((term, doc) => builder.addPosting(term, doc, 1));
  const index = await open(await builder.finish(encodeMetadata({ sources: [], tokenizerId: "identity" })));
  assert.deepEqual(await index.payloadBytes([1, 0]), [stored[1], stored[0]]);
  assert.ok((await index.payloadSpan([0]))[0].includes("\ufffd"));
  // Integers are not bytes, and are refused rather than written out.
  const ints = new MokujiBuilder({ ints: { valuesPerDoc: 1, scaleExponent: 0 } });
  ints.addDocumentValues([7]);
  ints.addPosting("a", 0, 1);
  const numbers = await open(await ints.finish(encodeMetadata({ sources: [], tokenizerId: "identity" })));
  await assert.rejects(numbers.payloadBytes([0]), /not opaque bytes/);
});

test("payloadAs: bytes gives every result's payload as stored, at the reads text costs", async () => {
  const names = await fixture("names");
  const enc = new TextEncoder();
  // Each API asked twice of a fresh index, as text then as bytes: the bytes
  // are the text's, and cost the same reads.
  const both = async (ask, payloadsOf) => {
    const text = await open(names);
    const bytes = await open(names);
    const asText = payloadsOf(await ask(text, {}));
    const asBytes = payloadsOf(await ask(bytes, { payloadAs: "bytes" }));
    assert.ok(asText.length > 0);
    assert.ok(asBytes.every((b) => b instanceof Uint8Array));
    assert.deepEqual(asBytes, asText.map((t) => enc.encode(t)));
    assert.deepEqual(bytes.stats, text.stats);
  };
  await both((ix, o) => ix.search("Schwarzwald", o), (r) => r.results.map((x) => x.payload));
  await both((ix, o) => ix.complete("bl", 10, o), (r) => r.payloads);
  await both((ix, o) => ix.lookup("bl", 20, o), (r) => r.results.map((x) => x.payload));
  await both((ix, o) => lookupPrefix(ix, "bl", 20, [], o), (r) => r.map((x) => x.payload));
  const collected = (ask) =>
    both(async (ix, o) => ask(MokujiCollection.of([ix]), o), (r) => r.payloads ?? r);
  await collected((c, o) => c.search("Schwarzwald", 10, o));
  await collected((c, o) => c.complete("bl", 10, o));
  await collected((c, o) => c.candidates("bl", 10, o));
  await collected((c, o) => c.payloads([{ segment: 0, doc: 0 }], o));
  // Integers are refused, as payloadBytes refuses them; and what is neither
  // text nor bytes is refused before anything is read.
  const ints = new MokujiBuilder({ ints: { valuesPerDoc: 1, scaleExponent: 0 } });
  ints.addDocumentValues([7]);
  ints.addPosting("a", 0, 1);
  const numbers = await open(await ints.finish(encodeMetadata({ sources: [], tokenizerId: "identity" })));
  await assert.rejects(numbers.search("a", { payloadAs: "bytes" }), /not opaque bytes/);
  const index = await open(names);
  const before = index.stats.requests;
  await assert.rejects(index.search("Schwarzwald", { payloadAs: "hex" }), TypeError);
  await assert.rejects(MokujiCollection.of([index]).complete("bl", 10, { payloadAs: "hex" }), TypeError);
  assert.equal(index.stats.requests, before);
});

test("a resident set of megabytes costs one read more", async () => {
  // 9.6 MB of payload offsets, read in one span after the opening read, however wide.
  const index = await open(await oneDocumentABlock(1_200_000));
  assert.equal(index.stats.requests, 2);
});

test("offsets in chunks cost megabytes nothing at open, and a read a chunk", async () => {
  // The same 1,200,000 blocks with the writer's default: offsets in chunks of
  // 16,384 blocks, so what is resident is 616 bytes of chunk index, and
  // opening is the opening read alone (SPEC.md §5.5.1a).
  const index = await open(await oneDocumentABlock(1_200_000, {}));
  assert.equal(index.stats.requests, 1);
  index.coalesce = false;

  // Two documents in one chunk, and one in another: two chunks, three blocks.
  index.resetStats();
  assert.deepEqual(await index.payloadSpan([5, 16_000, 900_000]), ["5", "16000", "900000"]);
  assert.equal(index.stats.requests, 5);

  // Held once read: the same chunks again cost only their blocks.
  index.resetStats();
  assert.deepEqual(await index.payloadSpan([6, 900_001]), ["6", "900001"]);
  assert.equal(index.stats.requests, 2);
});

test("offsets in chunks held from open cost one read, and none a query", async () => {
  // The same file, its chunks read when opening: one read more, however many
  // chunks, and then a query reads only its blocks.
  const bytes = await oneDocumentABlock(1_200_000, {});
  const index = await MokujiIndex.open(bytesSource(bytes), { residentPayloadOffsets: true });
  assert.equal(index.stats.requests, 2);
  index.coalesce = false;
  index.resetStats();
  assert.deepEqual(await index.payloadSpan([5, 16_000, 900_000, 1_199_999]), ["5", "16000", "900000", "1199999"]);
  assert.equal(index.stats.requests, 4);
});
