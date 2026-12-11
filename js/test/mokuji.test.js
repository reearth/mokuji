// The JavaScript reader, against the conformance suite.
//
// This is a third implementation of SPEC.md and the only one written for the
// transport the format was designed for, so it is the one most worth holding to
// the same cases as the others. Run with `npm test` in js/; it tests the built
// dist/, which is what everyone else imports.

import assert from "node:assert/strict";
import { openAsBlob } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";

import { MokujiCollection, MokujiError, MokujiIndex, TOKENIZERS, bigram, jaAddress, nameList, locate } from "../dist/index.js";

const CONFORMANCE = fileURLToPath(new URL("../../conformance/", import.meta.url));

/** A byte source over bytes in memory, which says their length as a file does. */
const sourceOf = (bytes) => ({ size: bytes.length, read: (offset, length) => bytes.subarray(offset, offset + length) });

/** A byte source over a file, so the reader can be run without a server. */
async function fileSource(name) {
  const bytes = new Uint8Array(await readFile(`${CONFORMANCE}fixtures/${name}.mokuji`));
  return {
    size: bytes.length,
    read: (offset, length) => bytes.subarray(offset, offset + length),
  };
}

/**
 * The subset of TOML the conformance cases use.
 *
 * Reading them rather than restating them: a copy of the expectations would
 * drift, and the whole point is that every implementation answers to the same
 * ones.
 */
function parseTables(text) {
  const tables = {};
  let current = null;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (!line) continue;
    const table = line.match(/^\[\[(\w+)\]\]$/);
    if (table) {
      current = {};
      (tables[table[1]] ??= []).push(current);
      continue;
    }
    const [, key, value] = line.match(/^(\w+)\s*=\s*(.*)$/) ?? [];
    if (!key) continue;
    current[key] = value.startsWith("[")
      ? JSON.parse(value.replace(/'/g, '"'))
      : value.startsWith('"')
        ? JSON.parse(value)
        : value === "true" || value === "false"
          ? value === "true"
          : Number(value);
  }
  return tables;
}

const tables = parseTables(await readFile(`${CONFORMANCE}cases.toml`, "utf8"));
const cases = tables.case;

test("the conformance suite is not empty", () => {
  assert.ok(cases.length > 0);
});

for (const testCase of cases) {
  test(`${testCase.name} (${testCase.fixture})`, async () => {
    const index = await MokujiIndex.open(await fileSource(testCase.fixture));
    // The cases count block by block; coalescing is checked against them below.
    index.coalesce = false;
    index.resetStats();

    // The cases give one query per term; a single-term case is a prefix, and a
    // multi-term one is an intersection, which this reader does not do — so
    // only the single-term cases apply.
    if (testCase.query.length !== 1) return;

    const { results } = await index.lookup(testCase.query[0], 100);
    const exact = results.filter((r) => r.term === index.normalize(testCase.query[0]));

    assert.deepEqual(exact.map((r) => r.doc), testCase.docs);
    assert.deepEqual(exact.map((r) => r.payload), testCase.payloads);

    // Resident, so asking for it is arithmetic rather than a request.
    if (testCase.attribute) {
      const column = index.column(testCase.attribute);
      assert.ok(column, `no column '${testCase.attribute}'`);
      assert.deepEqual(
        testCase.docs.map((doc) => column.values[doc]),
        testCase.values,
      );
    }

    // The one section a reader pays for only when it asks, and asking costs
    // exactly one read.
    if (testCase.positions) {
      const entry = await index.exact(index.normalize(testCase.query[0]));
      assert.ok(entry, "term is absent");
      const [postings] = await index.postingsSpan([entry]);
      const before = index.stats.requests;
      const places = await index.positions(entry, postings);
      assert.deepEqual(places, testCase.positions);
      assert.equal(index.stats.requests - before, 1, "positions must cost one read");
    }
  });
}

for (const testCase of tables.completion ?? []) {
  test(`completion: ${testCase.name} (${testCase.fixture})`, async () => {
    const index = await MokujiIndex.open(await fileSource(testCase.fixture));
    index.coalesce = false;
    index.resetStats();
    const { docs, payloads, fromTable } = await index.complete(testCase.prefix, testCase.limit);
    assert.deepEqual(docs, testCase.docs);
    assert.deepEqual(payloads, testCase.payloads);
    assert.equal(fromTable, testCase.from_table);
    assert.equal(index.stats.requests, testCase.reads);
  });
}

for (const testCase of tables.payload ?? []) {
  test(`payload: ${testCase.name} (${testCase.fixture})`, async () => {
    const index = await MokujiIndex.open(await fileSource(testCase.fixture));
    index.coalesce = false;
    index.resetStats();
    assert.deepEqual(await index.payloadSpan(testCase.docs), testCase.payloads);
    assert.equal(index.stats.requests, testCase.reads);
  });
}

test("the payload cases were read", () => {
  assert.ok((tables.payload ?? []).length > 0);
});

for (const testCase of tables.section ?? []) {
  test(`section: ${testCase.name} (${testCase.fixture})`, async () => {
    const index = await MokujiIndex.open(await fileSource(testCase.fixture));
    index.resetStats();
    if (testCase.refused) {
      await assert.rejects(index.applicationSection(testCase.id), (e) => e instanceof MokujiError && /not an application's/.test(e.message));
    } else {
      const got = await index.applicationSection(testCase.id);
      assert.equal(got !== null, testCase.found ?? true);
      if (testCase.text !== undefined) assert.equal(new TextDecoder().decode(got), testCase.text);
    }
    assert.equal(index.stats.requests, testCase.reads);
  });
}

test("the section cases were read", () => {
  assert.ok((tables.section ?? []).length > 0);
});

for (const testCase of tables.pair ?? []) {
  test(`pair: ${testCase.name} (${testCase.fixture} with ${testCase.source})`, async () => {
    const index = await MokujiIndex.open(await fileSource(testCase.fixture));
    const source = await MokujiIndex.open(await fileSource(testCase.source));
    for (const file of [index, source]) {
      file.coalesce = false;
      file.resetStats();
    }
    assert.equal(index.boundTo(source), testCase.holds);
    assert.equal(index.stats.requests + source.stats.requests, testCase.reads);
  });
}

test("the pair cases were read", () => {
  assert.ok((tables.pair ?? []).length > 0);
});

test("the malformed cases include a digest of the wrong length", () => {
  assert.ok((tables.malformed ?? []).some((c) => c.name === "digest-length"));
});

test("gives a file's digest, and states a bound source's", async () => {
  const names = await MokujiIndex.open(await fileSource("names"));
  assert.match(names.digest, /^sha2-256:[0-9a-f]{64}$/);
  const companion = await MokujiIndex.open(await fileSource("names-companion"));
  const bound = companion.sources.filter((s) => s.bound);
  assert.deepEqual(bound.map((s) => s.bound), [{ digest: names.digest, length: names.fileLength }]);
  // A file bound to nothing says so in every entry.
  const tiny = await MokujiIndex.open(await fileSource("tiny"));
  assert.ok(tiny.sources.every((s) => s.bound === null));
  assert.notEqual(tiny.digest, names.digest);
});

test("a digest by an algorithm the reader does not know is none, and nothing is bound to it", async () => {
  const bytes = new Uint8Array(await readFile(`${CONFORMANCE}fixtures/names.mokuji`));
  const names = await MokujiIndex.open(sourceOf(bytes));
  const at = names.sections.get(0x0002).offset;
  const unknown = bytes.slice();
  unknown[at] = 2;
  // And of another length, which only SHA-256's 33 bytes rule out: the digest
  // is the second entry of the table, after the metadata.
  const entry = 64 + 24;
  assert.equal(unknown[entry], 0x02);
  new DataView(unknown.buffer).setBigUint64(entry + 16, 32n, true);
  const index = await MokujiIndex.open(sourceOf(unknown));
  assert.equal(index.digest, null);
  const companion = await MokujiIndex.open(await fileSource("names-companion"));
  assert.equal(companion.boundTo(names), true);
  assert.equal(companion.boundTo(index), false);
});

test("a malformed binding opens, and is refused when asked about", async () => {
  // `names-companion` with the first digit of its bound digest made `G`, which
  // is no hexadecimal digit.
  const bytes = new Uint8Array(await readFile(`${CONFORMANCE}fixtures/names-companion.mokuji`));
  const key = new TextEncoder().encode("fdigestxIsha2-256:");
  const at = bytes.findIndex((_, i) => key.every((b, j) => bytes[i + j] === b)) + key.length;
  assert.ok(at >= key.length, "the companion states a digest");
  bytes[at] = "G".charCodeAt(0);
  const companion = await MokujiIndex.open(sourceOf(bytes));
  const names = await MokujiIndex.open(await fileSource("names"));
  assert.throws(() => companion.boundTo(names), MokujiError);
});

test("a source of another length is not the one a file was bound to", async () => {
  const names = await MokujiIndex.open(await fileSource("names"));
  const companion = await MokujiIndex.open(await fileSource("names-companion"));
  names.fileLength += 1;
  assert.equal(companion.boundTo(names), false);
  // A source that cannot say its length cannot say where a file shorter
  // than the opening read ends, and such a file is refused rather than taken
  // to end where the read did (SPEC.md §8).
  const bytes = new Uint8Array(await readFile(`${CONFORMANCE}fixtures/names.mokuji`));
  const unsized = (data) => MokujiIndex.open({ read: (offset, length) => data.subarray(offset, offset + length) });
  await assert.rejects(unsized(bytes), /cannot say how long the file is/);
  // A longer file it reads, and the digest alone is compared, as SPEC.md §6.1
  // allows where the length is not known: bytes after the last section
  // leave it as it is.
  const padded = new Uint8Array(bytes.length + 300 * 1024);
  padded.set(bytes);
  const far = await unsized(padded);
  assert.equal(far.fileLength, undefined);
  assert.equal(companion.boundTo(far), true);
});

for (const testCase of tables.locate ?? []) {
  test(`locate: ${testCase.name} (${testCase.fixture})`, async () => {
    const index = await MokujiIndex.open(await fileSource(testCase.fixture));
    index.coalesce = false;
    index.resetStats();
    const found = await locate(index, testCase.lat, testCase.lon);
    assert.equal(found.cell, testCase.cell);
    assert.equal(found.candidates, testCase.candidates);
    assert.deepEqual(found.inside.map((p) => p.label), testCase.inside);
    assert.equal(index.stats.requests, testCase.reads, "read count");
  });
}

test("the locate cases were read", () => {
  assert.ok((tables.locate ?? []).length > 0);
});

test("a file under a profile says which, and one before the registry says none", async () => {
  const cover = await MokujiIndex.open(await fileSource("cover"));
  assert.equal(cover.profile.id, "geohash-cover");
  assert.ok(Array.isArray(cover.profile.params.precisions));
  assert.equal((await MokujiIndex.open(await fileSource("cover-attrs"))).profile, null);
});

for (const testCase of tables.collection ?? []) {
  test(`collection: ${testCase.name}`, async () => {
    const manifest = JSON.parse(
      await readFile(`${CONFORMANCE}fixtures/${testCase.manifest}.json`, "utf8"),
    );
    const sources = new Map();
    for (const s of manifest.segments) sources.set(s.path, await fileSource(s.path.replace(/\.mokuji$/, "")));
    const collection = await MokujiCollection.open(manifest, (path) => sources.get(path), {
      countries: testCase.countries ?? null,
    });
    for (const segment of collection.segments) segment.coalesce = false;
    collection.resetStats();
    const { hits, payloads } = await collection.complete(testCase.prefix, testCase.limit);
    assert.deepEqual(hits.map((h) => h.segment), testCase.segments);
    assert.deepEqual(hits.map((h) => h.doc), testCase.docs);
    assert.deepEqual(payloads, testCase.payloads);
    assert.equal(collection.stats.requests, testCase.reads);
  });
}

test("reading neighbouring blocks together never costs more than the cases say", async () => {
  let fewer = 0;
  for (const testCase of cases.filter((c) => c.query.length === 1)) {
    const index = await MokujiIndex.open(await fileSource(testCase.fixture));
    index.resetStats();
    const { results } = await index.lookup(testCase.query[0], 100);
    const exact = results.filter((r) => r.term === index.normalize(testCase.query[0]));
    assert.deepEqual(exact.map((r) => r.doc), testCase.docs, testCase.name);
    assert.deepEqual(exact.map((r) => r.payload), testCase.payloads, testCase.name);
    assert.ok(index.stats.requests <= testCase.reads, testCase.name);
    if (index.stats.requests < testCase.reads) fewer += 1;
  }
  for (const testCase of tables.completion ?? []) {
    const index = await MokujiIndex.open(await fileSource(testCase.fixture));
    index.resetStats();
    const { docs, payloads } = await index.complete(testCase.prefix, testCase.limit);
    assert.deepEqual(docs, testCase.docs, testCase.name);
    assert.deepEqual(payloads, testCase.payloads, testCase.name);
    assert.ok(index.stats.requests <= testCase.reads, testCase.name);
    if (index.stats.requests < testCase.reads) fewer += 1;
  }
  for (const testCase of tables.payload ?? []) {
    const index = await MokujiIndex.open(await fileSource(testCase.fixture));
    index.resetStats();
    assert.deepEqual(await index.payloadSpan(testCase.docs), testCase.payloads, testCase.name);
    assert.ok(index.stats.requests <= testCase.reads, testCase.name);
    if (index.stats.requests < testCase.reads) fewer += 1;
  }
  // Payload blocks next to one another are common in the fixtures, so some
  // case has to come out cheaper, or coalescing is not happening at all.
  assert.ok(fewer > 0);
});

test("the completion cases were read", () => {
  assert.ok((tables.completion ?? []).length > 0);
});

test("name-list agrees with the other implementations", () => {
  assert.equal(nameList("  Black\u00a0 Sea "), "black sea");
  assert.equal(nameList("ＴＯＫＹＯ"), "tokyo");
  assert.equal(nameList("İstanbul"), "i\u0307stanbul");
  assert.equal(nameList("ΟΔΟΣ"), "οδος");
});

test("carries the license and the credit a file states", async () => {
  const names = await MokujiIndex.open(await fileSource("names"));
  assert.equal(names.license, "CC0-1.0");
  assert.equal(names.attribution, "Mokuji conformance fixtures");
  const tiny = await MokujiIndex.open(await fileSource("tiny"));
  assert.equal(tiny.license, null);
  assert.equal(tiny.attribution, null);
});

test("names what a file was derived from", async () => {
  const tiny = await MokujiIndex.open(await fileSource("tiny"));
  assert.equal(tiny.sources.length, 1);
  const [source] = tiny.sources;
  assert.match(source.contentHash, /^sha2-256:[0-9a-f]{64}$/);
  assert.equal(source.uri, "conformance/fixtures/tiny.corpus.txt");
  // Neither date is required, and a file that states none says nothing.
  assert.equal(source.retrieved, null);
  assert.equal(source.modified, null);
});

test("names what wrote a file, and how", async () => {
  const { generator } = await MokujiIndex.open(await fileSource("tiny"));
  assert.equal(generator.name, "build_fixtures.py");
  assert.equal(generator.version, "0.1");
  assert.equal(generator.params.terms_per_block, 2);
  assert.equal(generator.params.payload, "opaque");
});

test("reads a deflated file", async () => {
  // The fixtures the other implementations reproduce byte for byte are stored
  // raw, so without this the browser's decompression is never exercised.
  const index = await MokujiIndex.open(await fileSource("dict-deflate"));
  const { results } = await index.lookup("東京都千代田区丸の内1丁目1番1号", 10);

  assert.equal(results.length, 1);
  assert.equal(results[0].payload, "139.767201,35.681560");
});

test("reads a Blob as it reads any other source", async () => {
  // A Blob in memory, and one backed by the file on disk: both are read a
  // slice at a time, and answer and cost what a Source over the same bytes
  // does.
  const path = `${CONFORMANCE}fixtures/dict.mokuji`;
  const expected = await MokujiIndex.open(await fileSource("dict"));
  expected.resetStats();
  const want = await expected.lookup("東京都千代田区丸の内", 100);

  for (const blob of [new Blob([await readFile(path)]), await openAsBlob(path)]) {
    const index = await MokujiIndex.open(blob);
    assert.equal(index.fileLength, blob.size);
    index.resetStats();
    assert.deepEqual(await index.lookup("東京都千代田区丸の内", 100), want);
    assert.deepEqual(index.stats, expected.stats);
  }
});

test("decodes every CBOR type, since unknown metadata keys may hold any", async () => {
  const { decodeCbor } = await import("../dist/mokuji.js");
  // {"a": [-1, h'0102', true, false, null, 1.5 (half), 0.25 (single), 1.1 (double), 1(5)]}
  const bytes = new Uint8Array([
    0xa1, 0x61, 0x61, 0x89, 0x20, 0x42, 0x01, 0x02, 0xf5, 0xf4, 0xf6, 0xf9, 0x3e, 0x00,
    0xfa, 0x3e, 0x80, 0x00, 0x00, 0xfb, 0x3f, 0xf1, 0x99, 0x99, 0x99, 0x99, 0x99, 0x9a, 0xc1, 0x05,
  ]);
  assert.deepEqual(decodeCbor(bytes), {
    a: [-1, new Uint8Array([1, 2]), true, false, null, 1.5, 0.25, 1.1, 5],
  });
});

test("ja-address strips White_Space, not what String.trim strips", () => {
  // U+0085 is White_Space and String.trim keeps it; U+FEFF is not, and
  // String.trim takes it. TOKENIZERS.md names the property, as Rust and
  // Python read it.
  assert.equal(jaAddress("\u0085東京都\u0085"), "東京都");
  assert.equal(jaAddress("\ufeff東京都"), "\ufeff東京都");
});

test("a probe of zero reads no postings and matches nothing", async () => {
  const tiny = await MokujiIndex.open(await fileSource("tiny"));
  const found = await tiny.search("tokyo chuo", { any: true, probe: 0 });
  assert.equal(found.matched, 0);
  assert.equal(found.skipped, 2);
});

test("a prefix range costs the reads the specification says", async () => {
  const index = await MokujiIndex.open(await fileSource("dict"));
  index.coalesce = false;
  index.resetStats();

  const { results } = await index.lookup("東京都千代田区丸の内", 100);
  assert.equal(results.length, 3);
  // Two term blocks of two terms hold the three matches, and their documents
  // span two payload blocks. No postings: they are implied.
  assert.equal(index.stats.requests, 4);

  // The two payload blocks are neighbours, so a reader that coalesces reads
  // them as one.
  index.coalesce = true;
  index.resetStats();
  await index.lookup("東京都千代田区丸の内", 100);
  assert.equal(index.stats.requests, 3);
});

test("range returns the terms between two keys, both inclusive", async () => {
  const index = await MokujiIndex.open(await fileSource("dict"));
  const terms = async (low, high, limit) =>
    (await index.range(low, high, limit)).map((e) => new TextDecoder().decode(e.term));

  assert.deepEqual(await terms("東京都千代田区丸の内1丁目1番2号", "東京都港区赤坂1丁目1番1号"), [
    "東京都千代田区丸の内1丁目1番2号",
    "東京都千代田区丸の内2丁目1番1号",
    "東京都港区赤坂1丁目1番1号",
  ]);
  // Neither end has to be a term.
  assert.deepEqual(await terms("東京都千代田区丸の内1丁目1番1号a", "東京都千代田区丸の内3"), [
    "東京都千代田区丸の内1丁目1番2号",
    "東京都千代田区丸の内2丁目1番1号",
  ]);
  assert.deepEqual(await terms("東京都", "東京都千代田区丸の内9", 1), ["東京都千代田区丸の内1丁目1番1号"]);
  assert.deepEqual(await terms("北海道", "千葉県"), [], "an empty range reads nothing past its first block");
  // A limit of zero is asked for nothing, and reads nothing; a negative one is
  // refused.
  index.resetStats();
  assert.deepEqual(await terms("東京都", "東京都千代田区丸の内9", 0), []);
  assert.equal(index.stats.requests, 0);
  await assert.rejects(index.range("東京都", "東京都千代田区丸の内9", -1), RangeError);
});

test("holds the tokenizer the index declares", async () => {
  const index = await MokujiIndex.open(await fileSource("dict"));
  assert.equal(index.tokenizerId, "identity");
});

test("ja-address agrees with the other implementations", () => {
  // The same vectors the Rust tests use. A tokenizer is outside the format, but
  // an index is unreachable if two implementations disagree about it.
  const vectors = [
    ["東京都千代田区丸の内一丁目", "東京都千代田区丸の内1丁目"],
    ["東京都千代田区丸の内１丁目", "東京都千代田区丸の内1丁目"],
    ["札幌市北区北十一丁目", "札幌市北区北11丁目"],
    ["二十丁目", "20丁目"],
    ["百丁目", "100丁目"],
    ["千代田区一番町", "千代田区一番町"],
    ["京都市下京区五条", "京都市下京区五条"],
    ["一二丁目", "一二丁目"],
    ["  東京都　", "東京都"],
    ["ﾏﾙﾉｳﾁ", "マルノウチ"],
  ];
  for (const [input, expected] of vectors) {
    assert.equal(jaAddress(input), expected, input);
  }
});

test("exact finds a term without completing it", async () => {
  const index = await MokujiIndex.open(await fileSource("tiny"));

  // `tiny` is a document collection, so a term is a word.
  const entry = await index.exact("tokyo");
  assert.ok(entry, "expected 'tokyo' to be in the dictionary");
  assert.equal(new TextDecoder().decode(entry.term), "tokyo");

  assert.equal(await index.exact("toky"), null, "a proper prefix is not a term");
  assert.equal(await index.exact("tokyoo"), null, "an extension is not a term");
  assert.equal(await index.exact(""), null, "the empty string is not a term");
});

test("exact costs one dictionary read", async () => {
  const bytes = new Uint8Array(
    await readFile(`${CONFORMANCE}fixtures/tiny.mokuji`),
  );
  let reads = 0;
  const index = await MokujiIndex.open({
    size: bytes.length,
    read: (offset, length) => {
      reads += 1;
      return bytes.subarray(offset, offset + length);
    },
  });

  // The block a term would be in is answerable from the resident index, so a
  // term that is absent costs exactly what a term that is present does.
  const before = reads;
  await index.exact("tokyo");
  assert.equal(reads - before, 1);
  await index.exact("nowhere");
  assert.equal(reads - before, 2);
});

test("ja-address folds the spellings of a place name onto one", () => {
  // The registry writes both, so a reader that folded only one of them would
  // find the address it was not given.
  assert.equal(jaAddress("東京都千代田区丸ノ内一丁目"), jaAddress("東京都千代田区丸の内1丁目"));
  assert.equal(jaAddress("神奈川県茅ケ崎市"), jaAddress("神奈川県茅ヶ崎市"));
  assert.equal(jaAddress("三重県いなべ市北勢町二之瀬"), jaAddress("三重県いなべ市北勢町二の瀬"));

  // Left alone on purpose: `が` is an ordinary particle and folding it bought
  // nothing measurable, and `ハイツ` is a word.
  assert.notEqual(jaAddress("三重県亀山市みずきが丘"), jaAddress("三重県亀山市みずきヶ丘"));
  assert.equal(jaAddress("三重県亀山市関町富士ハイツ"), "三重県亀山市関町富士ハイツ");

  // Inside a katakana word these are letters, not connectives.
  assert.equal(jaAddress("マルノウチ"), "マルノウチ");
  assert.equal(jaAddress("ケーキ"), "ケーキ");
});

test("bigram splits as TOKENIZERS.md says", () => {
  assert.deepEqual(bigram("建築物"), ["建築", "築物"]);
  assert.deepEqual(bigram("CityGML"), ["citygml"]);
  assert.deepEqual(bigram("3D都市"), ["3d", "都市"]);
  assert.deepEqual(bigram("都"), ["都"]);
  // Split where ASCII meets CJK, after composition, and only there.
  assert.deepEqual(bigram("LOD2の建物"), ["lod2", "の建", "建物"]);
  assert.deepEqual(bigram("ＬＯＤ２の"), ["lod2", "の"]);
  assert.deepEqual(bigram("第3章"), ["第", "3", "章"]);
  assert.deepEqual(bigram("Aー"), ["a", "ー"]);
  assert.deepEqual(bigram("Zürich"), ["zü", "ür", "ri", "ic", "ch"]);
});

test("a bigram prefix is lowercased as its terms are", () => {
  // The terms are lowercased, so a prefix typed in capitals has to be, or
  // completion finds nothing that a search of the same text finds.
  assert.equal(TOKENIZERS["bigram"]("ＴＯＫ"), "tok");
  assert.equal(TOKENIZERS["bigram"]("LOD2の"), "lod2の");
  assert.equal(TOKENIZERS["ja-address-bigram"]("ABC丸の内一丁目"), "abc丸の内1丁目");
});

test("search ranks as mokuji search does", async () => {
  const tiny = await MokujiIndex.open(await fileSource("tiny"));
  // Scores to three places, as `mokuji search` prints them for the same file.
  const rounded = (r) => r.results.map((x) => [x.doc, x.score.toFixed(3), x.payload]);

  const all = await tiny.search("tokyo chuo");
  assert.deepEqual(rounded(all), [[1, "1.050", "35.671,139.772"]]);

  const any = await tiny.search("tokyo chuo", { any: true });
  assert.deepEqual(rounded(any), [
    [1, "1.050", "35.671,139.772"],
    [3, "0.693", "34.681,135.513"],
    [0, "0.357", "35.694,139.754"],
    [2, "0.357", "35.664,139.698"],
  ]);

  const probed = await tiny.search("tokyo chuo", { any: true, probe: 1 });
  assert.deepEqual(probed.probed.map((p) => p.term), ["chuo"]);
  assert.equal(probed.skipped, 1);

  assert.equal((await tiny.search("tokyo nowhere")).matched, 0);
  await assert.rejects(tiny.search("tokyo", { boost: "absent" }));
});

test("a filter leaves out documents before ranking", async () => {
  const tiny = await MokujiIndex.open(await fileSource("tiny"));
  const filter = (doc) => doc % 2 === 0;
  // Ranked as without the filter, the odd ones gone.
  const found = await tiny.search("tokyo chuo", { any: true, filter, limit: 1 });
  assert.equal(found.matched, 2);
  assert.deepEqual(found.results.map((x) => [x.doc, x.score.toFixed(3)]), [[0, "0.357"]]);
  assert.equal((await tiny.search("tokyo chuo", { filter })).matched, 0);
});

/**
 * Opens a malformed fixture and asks the case's question, step by step, and
 * returns the step that refused it — `open`, `lookup`, `postings`, `payload`
 * or `complete`, as `refused_at` names them — with what it threw, or null
 * when every step answered. Columns are decoded when the file is opened, so
 * an attribute case asks nothing more.
 */
async function refusedAt(testCase) {
  const step = async (name, run) => {
    try {
      return { value: await run() };
    } catch (error) {
      return { refused: { at: name, error } };
    }
  };
  const opened = await step("open", async () => MokujiIndex.open(await fileSource(testCase.fixture)));
  if (opened.refused) return opened.refused;
  const index = opened.value;
  if (testCase.query !== undefined) {
    const found = await step("lookup", () => index.exact(index.normalize(testCase.query)));
    if (found.refused || !found.value) return found.refused ?? null;
    const postings = await step("postings", () => index.postingsSpan([found.value]));
    if (postings.refused) return postings.refused;
    return (await step("payload", () => index.payloadSpan(postings.value[0].docs))).refused ?? null;
  }
  if (testCase.prefix !== undefined) {
    return (await step("complete", () => index.complete(testCase.prefix, testCase.limit))).refused ?? null;
  }
  return null;
}

for (const testCase of tables.malformed ?? []) {
  test(`malformed: ${testCase.name}`, async () => {
    const refused = await refusedAt(testCase);
    assert.ok(refused, `accepted: ${testCase.rule}`);
    const { at, error } = refused;
    // Refused with the reader's own error (SPEC.md §8). A TypeError or a
    // RangeError is the reader tripping over the file rather than refusing it.
    assert.ok(error instanceof MokujiError, `${testCase.rule}: threw ${error}`);
    assert.ok(
      !(error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError),
      `${testCase.rule}: ${error.name}: ${error.message}`,
    );
    // Where the case says, so that a rule let through and caught by another
    // later on is not taken for the rule enforced.
    if (testCase.refused_at !== undefined) {
      assert.equal(at, testCase.refused_at, `${testCase.rule}: refused at ${at}: ${error.message}`);
    }
  });
}

test("the malformed cases were read", () => {
  assert.ok((tables.malformed ?? []).length > 0);
});

test("a file with its payload offsets both resident and in chunks is refused when opened", async () => {
  // SPEC.md §5.5.1a: one form or the other, never both. Refused before any
  // query, and for that reason, not one met on the way.
  assert.ok((tables.malformed ?? []).some((c) => c.name === "chunk-both-forms"));
  await assert.rejects(MokujiIndex.open(await fileSource("malformed/chunk-both-forms")), {
    name: "MokujiError",
    message: "payload offsets are both resident and in chunks",
  });
});

// --- what decoding checks, and what it leaves to a verifier -----------------

/** `bytes` with section `id`'s content replaced by `content`, put at the end
 * of the file so that no other offset moves. */
function withSection(bytes, id, content) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const table = Number(view.getBigUint64(32, true));
  const count = view.getUint32(12, true);
  const out = new Uint8Array(bytes.length + content.length);
  out.set(bytes);
  out.set(content, bytes.length);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < count; i++) {
    const at = table + i * 24;
    if (outView.getUint16(at, true) !== id) continue;
    outView.setBigUint64(at + 8, BigInt(bytes.length), true);
    outView.setBigUint64(at + 16, BigInt(content.length), true);
    return out;
  }
  throw new Error(`no section ${id}`);
}

/** One bit-packed group at `width`, as SPEC.md §5.4.1 lays it out. */
function group(values, width) {
  const packed = new Uint8Array(Math.ceil((values.length * width) / 8));
  values.forEach((value, i) => {
    let v = BigInt(value);
    for (let bit = 0; bit < width; bit++, v >>= 1n) {
      const at = i * width + bit;
      if (v & 1n) packed[at >> 3] |= 1 << (at & 7);
    }
  });
  return Uint8Array.of(width, ...packed);
}

const tinyBytes = new Uint8Array(await readFile(`${CONFORMANCE}fixtures/tiny.mokuji`));
const DOC_LENGTHS = 0x0032;
const DOC_ATTRIBUTES = 0x0033;

test("a bit-packed group wider than its values need is read, up to a width of 64", async () => {
  // SPEC.md §5.4.1: minimal width is the writer's rule, not the reader's.
  const index = await MokujiIndex.open(sourceOf(withSection(tinyBytes, DOC_LENGTHS, group([3, 1, 4, 1], 64))));
  assert.deepEqual(index.docLengths, [3, 1, 4, 1]);
});

test("a bit-packed group over 64 bits wide is refused", async () => {
  await assert.rejects(MokujiIndex.open(sourceOf(withSection(tinyBytes, DOC_LENGTHS, group([3, 1, 4, 1], 65)))), {
    name: "MokujiError",
    message: "bit width 65 is over 64",
  });
});

test("a bit-packed value a number cannot hold exactly is refused rather than rounded", async () => {
  const wide = group([2n ** 53n, 1, 4, 1], 54);
  await assert.rejects(MokujiIndex.open(sourceOf(withSection(tinyBytes, DOC_LENGTHS, wide))), MokujiError);
});

test("an attribute column cut short in its name or its exponent is refused", async () => {
  const dict = new Uint8Array(await readFile(`${CONFORMANCE}fixtures/dict.mokuji`));
  const name = new TextEncoder().encode("importance");
  const values = group([40, 90, 85, 70, 60].map((v) => v * 2), 8);
  // The name's length says one byte more than there is.
  const longName = Uint8Array.of(1, name.length + 1, ...name);
  await assert.rejects(MokujiIndex.open(sourceOf(withSection(dict, DOC_ATTRIBUTES, longName))), MokujiError);
  // The name, then nothing: no exponent.
  const noExponent = Uint8Array.of(1, name.length, ...name);
  await assert.rejects(MokujiIndex.open(sourceOf(withSection(dict, DOC_ATTRIBUTES, noExponent))), MokujiError);
  // Whole, the same column reads.
  const whole = Uint8Array.of(1, name.length, ...name, 0, ...values);
  const index = await MokujiIndex.open(sourceOf(withSection(dict, DOC_ATTRIBUTES, whole)));
  assert.deepEqual(index.column("importance").values, [40, 90, 85, 70, 60]);
});

test("a column name keeps a leading byte order mark, as the character it is", async () => {
  const dict = new Uint8Array(await readFile(`${CONFORMANCE}fixtures/dict.mokuji`));
  const name = new TextEncoder().encode("﻿importance");
  const section = Uint8Array.of(1, name.length, ...name, 0, ...group([0, 0, 0, 0, 0], 0));
  const index = await MokujiIndex.open(sourceOf(withSection(dict, DOC_ATTRIBUTES, section)));
  assert.equal(index.column("importance"), undefined);
  assert.ok(index.column("﻿importance"));
});

test("a section table longer than its entries is read, and one shorter refused", async () => {
  const longer = tinyBytes.slice();
  const longerView = new DataView(longer.buffer);
  longerView.setUint32(40, longerView.getUint32(12, true) * 24 + 8, true);
  assert.deepEqual((await (await MokujiIndex.open(sourceOf(longer))).lookup("tokyo")).results.map((r) => r.doc), [0, 1, 2]);
  const shorter = tinyBytes.slice();
  const view = new DataView(shorter.buffer);
  view.setUint32(40, view.getUint32(12, true) * 24 - 1, true);
  await assert.rejects(MokujiIndex.open(sourceOf(shorter)), {
    name: "MokujiError",
    message: "the section table is shorter than its entries",
  });
});

test("a compressed unit is refused as a malformed file, however it fails", async () => {
  const index = await MokujiIndex.open(sourceOf(tinyBytes));
  const unit = (length, stream) => {
    const head = [];
    for (let v = length; ; v = Math.floor(v / 128)) {
      if (v < 128) {
        head.push(v);
        break;
      }
      head.push((v % 128) | 0x80);
    }
    return Uint8Array.of(...head, ...stream);
  };
  const text = new TextEncoder().encode("hello, hello, hello");
  const stream = deflateRawSync(text);
  assert.deepEqual(await index.unit(unit(text.length, stream), 1), text);
  const refused = async (bytes, message) => {
    await assert.rejects(index.unit(bytes, 1), (error) => {
      assert.ok(error instanceof MokujiError, String(error));
      if (message) assert.match(error.message, message);
      return true;
    });
  };
  // More than 2^30, before any of it is decompressed.
  await refused(unit(2 ** 30 + 1, stream), /2\^30/);
  // Output longer or shorter than declared.
  await refused(unit(text.length - 1, stream), /declared length/);
  await refused(unit(text.length + 1, stream), /declared length/);
  // Not deflate at all, and deflate with a byte after it.
  await refused(unit(text.length, Uint8Array.of(0xff, 0xff, 0xff, 0xff)));
  await refused(unit(text.length, Uint8Array.of(...stream, 0)));
  // A varint of ten bytes is read; one of eleven, or one past 64 bits, is not.
  const ten = Uint8Array.of(text.length | 0x80, ...new Array(8).fill(0x80), 0x00, ...stream);
  assert.deepEqual(await index.unit(ten, 1), text);
  await refused(Uint8Array.of(text.length | 0x80, ...new Array(9).fill(0x80), 0x00, ...stream), /ten bytes/);
  await refused(Uint8Array.of(...new Array(9).fill(0x80), 0x02, ...stream), /64 bits/);
});
