// What the four libraries share beyond the conformance cases: phrases and
// ranking without payload, a collection's search, manifests, the metadata a
// reader exposes, the errors it throws, and how a file is opened. The other
// languages' tests ask the same questions with the same answers.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  BuildError,
  MokujiBuilder,
  MokujiCollection,
  MokujiError,
  MokujiIndex,
  NoColumnError,
  SECTION_DIGEST,
  SECTION_META,
  SECTION_PAYLOAD,
  SECTION_POSITIONS,
  SECTION_TERM_BLOCKS,
  decodeCbor,
  locate,
  lookupPrefix,
  encodeCbor,
  encodeMetadata,
  manifestToJson,
  parseManifest,
  within,
} from "../dist/index.js";

const FIXTURES = fileURLToPath(new URL("../../conformance/fixtures/", import.meta.url));
const bytesSource = (bytes) => ({ size: bytes.length, read: (offset, length) => bytes.subarray(offset, offset + length) });
const fixtureBytes = async (name) => new Uint8Array(await readFile(`${FIXTURES}${name}.mokuji`));
const fixture = async (name, options) => MokujiIndex.open(bytesSource(await fixtureBytes(name)), options);
const docs = (found) => found.results.map((r) => r.doc);

// --- phrases -------------------------------------------------------------------
//
// `tiny`: 0 "tokyo chiyoda", 1 "tokyo chuo", 2 "tokyo shibuya", 3 "osaka chuo".

test("phrase: the terms at consecutive positions, in the order typed", async () => {
  const tiny = await fixture("tiny");
  assert.deepEqual(docs(await tiny.search("tokyo chuo", { phrase: true })), [1]);
  assert.deepEqual(docs(await tiny.search("chuo tokyo", { phrase: true })), []);
  assert.deepEqual(docs(await tiny.search("osaka chuo", { phrase: true })), [3]);
  // A union is a phrase only where every term is.
  assert.deepEqual(docs(await tiny.search("tokyo chuo", { phrase: true, any: true })), [1]);
});

test("phrase: a probe tests the terms it read, at the places they were typed", async () => {
  const tiny = await fixture("tiny");
  // `chuo` is the rarer, so it alone is read, and alone it is a phrase
  // wherever it occurs: ranked as the plain search with the same probe. A
  // probe leaving a term out is a union's: an intersection refuses it.
  const probed = await tiny.search("tokyo chuo", { phrase: true, any: true, probe: 1 });
  assert.deepEqual(probed.probed.map((p) => p.term), ["chuo"]);
  assert.deepEqual(docs(probed), docs(await tiny.search("tokyo chuo", { any: true, probe: 1 })));
  assert.deepEqual(docs(probed), [1, 3]);
});

test("phrase: tested after the filter, and not read when nothing is left", async () => {
  const tiny = await fixture("tiny");
  tiny.resetStats();
  await tiny.search("tokyo chuo", { filter: (doc) => doc !== 1 });
  const plain = tiny.stats.requests;
  tiny.resetStats();
  const found = await tiny.search("tokyo chuo", { phrase: true, filter: (doc) => doc !== 1 });
  assert.deepEqual(docs(found), []);
  assert.equal(tiny.stats.requests, plain, "no positions read");
  // And one read per term when something is.
  tiny.resetStats();
  await tiny.search("tokyo chuo");
  const unphrased = tiny.stats.requests;
  tiny.resetStats();
  await tiny.search("tokyo chuo", { phrase: true });
  assert.equal(tiny.stats.requests, unphrased + 2);
});

test("phrase: a file without positions is refused", async () => {
  const dict = await fixture("dict");
  await assert.rejects(dict.search("東京都", { phrase: true }), (error) => {
    assert.ok(error instanceof MokujiError);
    assert.match(error.message, /this index carries no positions, so it cannot test a phrase/);
    return true;
  });
});

// --- ranking without payload ----------------------------------------------------

test("rank: the documents and scores search gives, and no payload read", async () => {
  const tiny = await fixture("tiny");
  const searched = await tiny.search("tokyo chuo");
  const payload = tiny.sections.get(SECTION_PAYLOAD);
  const inPayload = [];
  tiny.onRequest = ({ offset }) => {
    if (offset >= payload.offset && offset < payload.offset + payload.length) inPayload.push(offset);
  };
  const ranked = await tiny.rank(["tokyo", "chuo"]);
  assert.deepEqual(
    ranked.ranked,
    searched.results.map(({ doc, score }) => ({ doc, score })),
  );
  assert.deepEqual(ranked.probed, searched.probed);
  assert.equal(ranked.skipped, 0);
  assert.deepEqual(inPayload, [], "rank reads no payload");
  // Where search does read it.
  await tiny.search("tokyo chuo");
  assert.ok(inPayload.length > 0);
});

// --- a collection's search ------------------------------------------------------

/** A segment of documents split at spaces, one per text. */
async function segment(texts) {
  const builder = new MokujiBuilder({ termsPerBlock: 4, docsPerPayloadBlock: 2 });
  const postings = new Map();
  texts.forEach((text, doc) => {
    builder.addDocument(text);
    for (const term of new Set(text.split(" "))) postings.set(term, [...(postings.get(term) ?? []), doc]);
  });
  for (const term of [...postings.keys()].sort()) for (const doc of postings.get(term)) builder.addPosting(term, doc);
  return builder.finish(
    encodeMetadata({ sources: [{ contentHash: "sha2-256:" + "0".repeat(64) }], tokenizerId: "space-split" }),
  );
}

/** Two segments; the first's document 0 deleted. */
async function twoSegments() {
  const files = new Map([
    ["base.mokuji", await segment(["tokyo chiyoda", "tokyo chuo", "osaka chuo"])],
    ["delta.mokuji", await segment(["tokyo chuo", "kyoto"])],
  ]);
  const manifest = {
    mokuji_manifest: "0.1",
    generation: 2,
    segments: [
      { path: "base.mokuji", content_hash: "sha2-256:" + "a".repeat(64), length: files.get("base.mokuji").length, deletes: [0] },
      { path: "delta.mokuji", content_hash: "sha2-256:" + "b".repeat(64), length: files.get("delta.mokuji").length },
    ],
  };
  return MokujiCollection.open(manifest, (path) => bytesSource(files.get(path)));
}

test("collection search: every live document holding the terms, in collection order", async () => {
  const collection = await twoSegments();
  const chuo = await collection.search("chuo");
  assert.deepEqual(chuo.terms, ["chuo"]);
  assert.equal(chuo.matched, 3);
  assert.deepEqual(chuo.hits, [
    { segment: 0, doc: 1 },
    { segment: 0, doc: 2 },
    { segment: 1, doc: 0 },
  ]);
  assert.deepEqual(chuo.payloads, ["tokyo chuo", "osaka chuo", "tokyo chuo"]);

  // The delete takes `tokyo chiyoda`; the limit counts hits, not segments.
  const tokyo = await collection.search("tokyo", 1);
  assert.equal(tokyo.matched, 2);
  assert.deepEqual(tokyo.hits, [{ segment: 0, doc: 1 }]);
  assert.deepEqual(tokyo.payloads, ["tokyo chuo"]);

  assert.deepEqual((await collection.search("tokyo chuo")).hits, [
    { segment: 0, doc: 1 },
    { segment: 1, doc: 0 },
  ]);
  assert.equal((await collection.search("kyoto chuo")).matched, 0);
  assert.equal((await collection.search("")).matched, 0);
});

test("collection search: the conformance collection, its delete left out", async () => {
  const manifest = JSON.parse(await readFile(`${FIXTURES}collection.json`, "utf8"));
  const files = new Map();
  for (const s of manifest.segments) files.set(s.path, await fixtureBytes(s.path.replace(/\.mokuji$/, "")));
  const collection = await MokujiCollection.open(manifest, (path) => bytesSource(files.get(path)));
  const hits = async (query) => (await collection.search(query)).hits.map((h) => [h.segment, h.doc]);
  assert.deepEqual(await hits("Tokyo Tower"), [[1, 1]]);
  assert.deepEqual(await hits("Black Sea"), []);
  assert.deepEqual(await hits("Black Mountain"), [[1, 0]]);
  assert.deepEqual(await hits("Schwarzwald"), [[0, 1]]);
  assert.deepEqual((await collection.search("Schwarzwald")).payloads, ["Black Forest"]);
});

test("a collection refuses a segment it does not have, and with none a query is one term", async () => {
  const collection = await twoSegments();
  await assert.rejects(collection.liveIn(5, "tokyo", 1), /the collection has no segment 5/);
  await assert.rejects(collection.payloads([{ segment: 9, doc: 0 }]), (e) => e instanceof MokujiError);
  const empty = MokujiCollection.of([]);
  const found = await empty.search("tokyo chuo");
  assert.deepEqual([found.terms, found.matched, found.hits], [["tokyo chuo"], 0, []]);
});

const fixtureManifest = async () => JSON.parse(await readFile(`${FIXTURES}collection.json`, "utf8"));

test("files already open are a collection of whole files", async () => {
  const c = MokujiCollection.of([await fixture("names")]);
  assert.equal(c.manifest, null);
  assert.equal(c.manifestSegments, 1);
  // The manifest deletes it; without one, nothing does.
  const found = await c.search("Black Sea");
  assert.deepEqual(found.hits, [{ segment: 0, doc: 0 }]);
  assert.deepEqual(found.payloads, ["Black Sea"]);
});

test("files already open under their manifest answer as it opened them", async () => {
  const c = MokujiCollection.of([await fixture("names"), await fixture("names-delta")], await fixtureManifest());
  assert.equal(c.manifestSegments, 2);
  assert.deepEqual((await c.search("Black Sea")).hits, []);
  assert.deepEqual((await c.search("Black Mountain")).hits, [{ segment: 1, doc: 0 }]);
});

test("files already open are refused as open refuses them", async () => {
  const manifest = await fixtureManifest();
  const [names, delta, dict] = [await fixture("names"), await fixture("names-delta"), await fixture("dict")];
  assert.throws(() => MokujiCollection.of([names], manifest), /2 segments listed and 1 given/);
  assert.throws(() => MokujiCollection.of([names, dict]), /tokenized/);
  manifest.segments[0].deletes = [6];
  assert.throws(() => MokujiCollection.of([names, delta], manifest), /has deletes that are out of order or out of range/);
});

test("a place no segment is in opens an empty collection", async () => {
  const manifest = await fixtureManifest();
  manifest.segments[0].region = { countries: ["DE"] };
  const c = await MokujiCollection.open(manifest, (path) => bytesSource(new Uint8Array()), { countries: ["FR"] });
  assert.equal(c.segments.length, 0);
  assert.equal(c.manifestSegments, 2);
  assert.deepEqual((await c.search("Black")).hits, []);
});

test("collection search: a missing term ends a segment without reading the rest", async () => {
  const collection = await twoSegments();
  for (const index of collection.segments) index.coalesce = false;
  collection.resetStats();
  // `nowhere` is in no segment: one dictionary block each, and nothing else.
  await collection.search("nowhere chuo");
  assert.equal(collection.stats.requests, 2);
});

// --- manifests ------------------------------------------------------------------

test("manifest: written down as the Rust writer writes it", async () => {
  const text = await readFile(`${FIXTURES}collection.json`, "utf8");
  assert.equal(manifestToJson(parseManifest(text)), text);
  // Unknown keys are read past, and not written back.
  const extra = text.replace("{", '{\n  "published": "2026-09-30",');
  assert.equal(manifestToJson(parseManifest(extra)), text);
});

test("manifest: within keeps what has no region and what includes the place", async () => {
  const manifest = parseManifest(await readFile(`${FIXTURES}collection.json`, "utf8"));
  assert.equal(within(manifest, ["JP"]).segments.length, 2);
  const elsewhere = within(manifest, ["FR"]);
  assert.deepEqual(elsewhere.segments.map((s) => s.path), ["names.mokuji"]);
  assert.deepEqual(elsewhere.segments[0].deletes, [0]);
});

test("manifest: refuses what it cannot trust", async () => {
  const good = JSON.parse(await readFile(`${FIXTURES}collection.json`, "utf8"));
  const bad = (change) => {
    const copy = structuredClone(good);
    change(copy);
    return JSON.stringify(copy);
  };
  const refusals = [
    bad((m) => (m.segments[0].deletes = [7, 2])),
    bad((m) => (m.segments[0].deletes = [2, 2])),
    bad((m) => (m.segments[1].content_hash = "abcd")),
    bad((m) => (m.mokuji_manifest = "1.0")),
    bad((m) => (m.segments = [])),
    bad((m) => (m.segments[0].path = "")),
    ...[[], ["jp"], ["JPN"], ["JP", "JP"]].map((countries) => bad((m) => (m.segments[1].region = { countries }))),
    "not json",
  ];
  for (const text of refusals) assert.throws(() => parseManifest(text), MokujiError, text);
});

test("manifest: reads a segment's companions, and refuses one that is not whole", async () => {
  const text = await readFile(`${FIXTURES}collection.json`, "utf8");
  const manifest = parseManifest(text);
  assert.equal(manifest.segments[0].companions.length, 1);
  const [companion] = manifest.segments[0].companions;
  assert.equal(companion.path, "names-companion.mokuji");
  assert.match(companion.content_hash, /^sha2-256:[0-9a-f]{64}$/);
  assert.equal(companion.length, (await readFile(`${FIXTURES}names-companion.mokuji`)).length);
  assert.equal(companion.kind, "ids");
  // Not part of the collection: no segment is made of it.
  assert.deepEqual(manifest.segments.map((s) => s.path), ["names.mokuji", "names-delta.mokuji"]);
  assert.equal(manifest.segments[1].companions, undefined);

  const good = JSON.parse(text);
  const bad = (change) => {
    const copy = structuredClone(good);
    change(copy.segments[0].companions[0]);
    return JSON.stringify(copy);
  };
  const refusals = [
    bad((c) => delete c.kind),
    bad((c) => (c.kind = "")),
    bad((c) => (c.path = "")),
    bad((c) => delete c.path),
    bad((c) => (c.content_hash = "abcd")),
    bad((c) => (c.content_hash = "sha2-256:ABCD")),
    bad((c) => delete c.length),
    bad((c) => (c.length = -1)),
  ];
  for (const refused of refusals) assert.throws(() => parseManifest(refused), MokujiError, refused);
});

test("manifest: a collection is opened only from one that parses", async () => {
  const collection = parseManifest(await readFile(`${FIXTURES}collection.json`, "utf8"));
  await assert.rejects(
    MokujiCollection.open({ ...collection, mokuji_manifest: "1.0" }, () => bytesSource(new Uint8Array())),
    MokujiError,
  );
});

test("manifest: a URL that answers with something other than JSON is refused", async () => {
  const fakeFetch = async () => new Response("<html>not a manifest</html>", { status: 200 });
  await assert.rejects(
    MokujiCollection.open("https://example.invalid/world.json", undefined, { fetch: fakeFetch }),
    (e) => e instanceof MokujiError && /^manifest:/.test(e.message),
  );
});

// --- metadata, CBOR and errors --------------------------------------------------

test("exposes the generation, the attrs and the tokenizer's parameters", async () => {
  const tiny = await fixture("tiny");
  assert.equal(tiny.generation, 1);
  assert.equal(tiny.attrs, null);
  assert.deepEqual(tiny.tokenizerParams, {});

  const builder = new MokujiBuilder();
  builder.addDocument("x");
  builder.addPosting("x", 0);
  const built = await MokujiIndex.open(
    bytesSource(
      await builder.finish(
        encodeMetadata({
          generation: 7,
          sources: [{ contentHash: "sha2-256:" + "0".repeat(64) }],
          tokenizerId: "identity",
          tokenizerParams: { fold: "nfkc" },
          attrs: { "geohash-precisions": "5,6" },
        }),
      ),
    ),
  );
  assert.equal(built.generation, 7);
  assert.deepEqual(built.attrs, { "geohash-precisions": "5,6" });
  assert.deepEqual(built.tokenizerParams, { fold: "nfkc" });
});

test("reads a float, a boolean and a null in attrs, and any value under a key it does not use", async () => {
  // cases.toml, `tiny-lenient`: the same attrs in every reader.
  const lenient = await fixture("tiny-lenient");
  assert.deepEqual(lenient.attrs, { note: null, ratio: 0.5, public: true });
  assert.equal(lenient.tokenizerId, "space-split");
});

test("decodeCbor stores a key named __proto__ as a key, not as the map's prototype", () => {
  // {"__proto__": {"generation": 1}}
  const key = new TextEncoder().encode("__proto__");
  const gen = new TextEncoder().encode("generation");
  const bytes = new Uint8Array([0xa1, 0x69, ...key, 0xa1, 0x6a, ...gen, 0x01]);
  const map = decodeCbor(bytes);
  assert.equal(Object.getPrototypeOf(map), Object.prototype);
  assert.ok(Object.hasOwn(map, "__proto__"));
  assert.deepEqual(map["__proto__"], { generation: 1 });
  // Not found through a prototype it was never meant to be.
  assert.equal(map.generation, undefined);
  assert.ok(Object.hasOwn({ ...map }, "__proto__"));
});

test("decodeCbor keeps a leading byte order mark in text, as the other readers do", () => {
  // "\u{feff}a"
  assert.equal(decodeCbor(new Uint8Array([0x64, 0xef, 0xbb, 0xbf, 0x61])), "\u{feff}a");
});

test("decodeCbor reads one item and refuses what follows it", () => {
  const bytes = encodeCbor({ a: [1, "two"], b: "c" });
  assert.deepEqual(decodeCbor(bytes), { a: [1, "two"], b: "c" });
  const longer = new Uint8Array([...bytes, 0]);
  assert.throws(() => decodeCbor(longer), MokujiError);
  assert.throws(() => decodeCbor(new Uint8Array()), MokujiError);
});

test("decodeCbor refuses what is cut short, and what claims more than it holds", () => {
  // A head whose argument is missing; an array of two holding one; an
  // array claiming four billion items in five bytes, refused at once.
  for (const bytes of [Uint8Array.of(0x19, 0x01), Uint8Array.of(0x82, 0x01), Uint8Array.of(0x9a, 0xff, 0xff, 0xff, 0xff)]) {
    assert.throws(() => decodeCbor(bytes), (e) => e instanceof MokujiError && /truncated/.test(e.message));
  }
  assert.throws(() => decodeCbor(Uint8Array.of(0x5a, 0xff, 0xff, 0xff, 0xff)), MokujiError);
  assert.throws(() => decodeCbor(Uint8Array.of(0xbb, 0, 0, 0, 1, 0, 0, 0, 0)), MokujiError);
});

test("decodeCbor reads an unassigned simple value as null, never as an integer", () => {
  // simple(16), undefined, simple(32) and simple(255) are null, as in the
  // Python and Go readers; simple(16) in the two-byte form is not
  // well-formed (RFC 8949 §3.3).
  assert.deepEqual(decodeCbor(Uint8Array.of(0x84, 0xf0, 0xf7, 0xf8, 0x20, 0xf8, 0xff)), [null, null, null, null]);
  assert.throws(() => decodeCbor(Uint8Array.of(0xf8, 0x10)), MokujiError);
});

/** A file of one document whose metadata section is `meta`, as given. */
async function withMeta(meta) {
  const builder = new MokujiBuilder();
  builder.addDocument("x");
  builder.addPosting("x", 0);
  return builder.finish(meta);
}

test("metadata followed by bytes it does not account for is refused", async () => {
  const meta = encodeMetadata({ sources: [{ contentHash: "sha2-256:" + "0".repeat(64) }], tokenizerId: "identity" });
  await MokujiIndex.open(bytesSource(await withMeta(meta)));
  const longer = new Uint8Array([...meta, 0]);
  await assert.rejects(MokujiIndex.open(bytesSource(await withMeta(longer))), MokujiError);
});

test("a generation that is not a non-negative integer reads as 0", async () => {
  const meta = encodeCbor({ generation: "seven", tokenizer: { id: "identity", params: {} } });
  assert.equal((await MokujiIndex.open(bytesSource(await withMeta(meta)))).generation, 0);
});

test("phrase: positions that do not number the postings' documents are refused", async () => {
  const tiny = await fixture("tiny");
  tiny.positions = async () => [];
  await assert.rejects(tiny.search("tokyo chuo", { phrase: true }), /positions disagree with the postings/);
});

test("phrase: a term asked twice reads its positions once", async () => {
  const tiny = await fixture("tiny");
  let reads = 0;
  const positions = tiny.positions.bind(tiny);
  tiny.positions = (...args) => ((reads += 1), positions(...args));
  await tiny.search("tokyo tokyo", { phrase: true });
  assert.equal(reads, 1);
});

test("a boost the file lacks is refused before a phrase it cannot test", async () => {
  const dict = await fixture("dict");
  await assert.rejects(dict.search("東京都", { phrase: true, boost: "absent" }), NoColumnError);
});

test("lookupPrefix with a limit of 0 reads nothing", async () => {
  const dict = await fixture("dict");
  dict.resetStats();
  assert.deepEqual(await lookupPrefix(dict, "東京都", 0, ["東京都千代田区"]), []);
  assert.equal(dict.stats.requests, 0);
});

test("locate: what the caller says counts only when it says something", async () => {
  const dict = await fixture("dict");
  // Nothing given that counts, and the file says nothing: refused.
  for (const options of [{ precisions: [], scale: 1e5 }, { precisions: [5], scale: 0 }, { precisions: [5], scale: NaN }]) {
    await assert.rejects(locate(dict, 35.68, 139.76, options), /geohash precisions/);
  }
  for (const precisions of [[0], [13], [5.5]]) {
    await assert.rejects(locate(dict, 35.68, 139.76, { precisions, scale: 1e5 }), MokujiError);
  }
  assert.deepEqual((await locate(dict, 35.68, 139.76, { precisions: [5], scale: 1e5 })).inside, []);
});

test("refusals are the library's own errors", async () => {
  const tiny = await fixture("tiny");
  await assert.rejects(tiny.search("tokyo", { boost: "absent" }), (error) => {
    assert.ok(error instanceof NoColumnError && error instanceof MokujiError);
    assert.equal(error.column, "absent");
    return true;
  });
  await assert.rejects(MokujiIndex.open(bytesSource(new Uint8Array(100))), MokujiError);
  assert.throws(() => new MokujiBuilder({ termsPerBlock: 0 }), BuildError);
});

test("section identifiers are the specification's", () => {
  assert.equal(SECTION_META, 0x0001);
  assert.equal(SECTION_DIGEST, 0x0002);
  assert.equal(SECTION_TERM_BLOCKS, 0x0011);
  assert.equal(SECTION_POSITIONS, 0x0060);
});

// --- opening --------------------------------------------------------------------

test("a resident dictionary the opening read holds costs no read more, and none to look a term up", async () => {
  const fetched = await fixture("dict");
  const held = await fixture("dict", { residentDictionary: true });
  // The fixture is smaller than the opening read, which holds its dictionary too.
  assert.equal(held.stats.requests, fetched.stats.requests);
  for (const index of [fetched, held]) index.resetStats();
  const term = "東京都千代田区丸の内1丁目1番1号";
  assert.deepEqual(await held.exact(term), await fetched.exact(term));
  assert.deepEqual(await held.prefix("東京都", 100), await fetched.prefix("東京都", 100));
  assert.equal(held.stats.requests, 0);
  assert.ok(fetched.stats.requests > 0);
});

// --- what a writer is given ------------------------------------------------------
//
// Refused at the call that gives it, not at finish, and not written into a file
// that fails its reader.

test("a build that stores positions refuses a posting without them", async () => {
  const builder = new MokujiBuilder({ positions: true });
  builder.addDocument("a");
  assert.throws(() => builder.addPosting("tokyo", 0), BuildError);
  // The refused call recorded nothing.
  builder.addPostingAt("tokyo", 0, [3]);
  const index = await MokujiIndex.open(
    bytesSource(await builder.finish(encodeMetadata({ sources: [], tokenizerId: "identity" }))),
  );
  assert.deepEqual(docs(await index.search("tokyo")), [0]);
});

test("positions are non-negative integers", () => {
  const builder = new MokujiBuilder({ positions: true });
  builder.addDocument("a");
  for (const positions of [[-1], [0, 1.5], [2 ** 53], [NaN]]) {
    assert.throws(() => builder.addPostingAt("tokyo", 0, positions), BuildError, String(positions));
  }
  builder.addPostingAt("tokyo", 0, [0, 2 ** 53 - 1]);
});

test("a document's payload is bytes or text", () => {
  const builder = new MokujiBuilder();
  for (const payload of [5, [1, 2], null, undefined, {}]) {
    assert.throws(() => builder.addDocument(payload), BuildError, String(payload));
  }
  assert.equal(builder.documents, 0);
  builder.addDocument(new Uint8Array([1]));
  builder.addDocument("a");
  assert.throws(() => builder.addPosting(5, 0), BuildError);
  assert.throws(() => builder.addSection(0x8000, "abc"), BuildError);
});

test("metadata refuses a content hash not in its form, and an empty tokenizer or generator", () => {
  const encode = (change) =>
    encodeMetadata({ sources: [{ contentHash: "sha2-256:00ff" }], tokenizerId: "identity", ...change });
  encode({});
  encode({ sources: [{ contentHash: "x:0" }] });
  for (const contentHash of ["abcd", "sha2-256:EF", ":00", "sha2-256:", "sha2-256:00:ff", "sha2-256:00 "]) {
    assert.throws(() => encode({ sources: [{ contentHash }] }), BuildError, contentHash);
  }
  assert.throws(() => encode({ tokenizerId: "" }), BuildError);
  assert.throws(() => encode({ tokenizerId: undefined }), BuildError);
  assert.throws(() => encode({ generatorName: "" }), BuildError);
});

test("a URL is fetched with the fetch it is given", async () => {
  const bytes = await fixtureBytes("tiny");
  const asked = [];
  const fakeFetch = async (url, init) => {
    asked.push(url);
    const [, first, last] = init.headers.Range.match(/bytes=(\d+)-(\d+)/);
    const end = Math.min(Number(last) + 1, bytes.length);
    return new Response(bytes.slice(Number(first), end), {
      status: 206,
      headers: { "Content-Range": `bytes ${first}-${end - 1}/${bytes.length}` },
    });
  };
  const index = await MokujiIndex.open("https://example.invalid/tiny.mokuji", { fetch: fakeFetch });
  assert.deepEqual(docs(await index.search("tokyo chuo")), [1]);
  assert.ok(asked.length > 0 && asked.every((url) => url === "https://example.invalid/tiny.mokuji"));
});

// --- query arguments -------------------------------------------------------------

test("an intersection refuses a probe that leaves a term out", async () => {
  // It would return documents lacking the terms it did not read, as `mokuji
  // search` refuses to. A probe that reads every term changes nothing.
  const tiny = await fixture("tiny");
  tiny.resetStats();
  for (const probe of [0, 1]) {
    await assert.rejects(tiny.search("tokyo chuo", { probe }), /an intersection needs every term/);
    await assert.rejects(tiny.rank(["tokyo", "chuo"], { probe }), MokujiError);
  }
  assert.equal(tiny.stats.requests, 0);
  assert.deepEqual(docs(await tiny.search("tokyo chuo", { probe: 2 })), docs(await tiny.search("tokyo chuo")));
});

test("a boost without document lengths is refused", async () => {
  // No document lengths, no scores: the column would have nothing to be
  // added to, and the results would come in document order unboosted.
  const dict = await fixture("dict");
  dict.resetStats();
  await assert.rejects(
    dict.search("東京都千代田区丸の内1丁目1番1号", { boost: "importance" }),
    (error) => error instanceof MokujiError && /no document lengths/.test(error.message),
  );
  assert.equal(dict.stats.requests, 0);
});

test("a limit of zero reads nothing, and a negative one is refused", async () => {
  const tiny = await fixture("tiny");
  const names = await fixture("names");
  tiny.resetStats();
  names.resetStats();
  const found = await tiny.search("tokyo chuo", { limit: 0 });
  assert.deepEqual([found.results, found.matched], [[], 0]);
  assert.deepEqual((await tiny.lookup("c", 0)).results, []);
  assert.deepEqual((await tiny.lookup("", 0)).results, []);
  assert.deepEqual((await tiny.complete("o", 0)).docs, []);
  // From the completions section, or past it, alike.
  assert.deepEqual((await names.complete("t", 0)).docs, []);
  assert.deepEqual((await names.complete("tokyo", 0)).docs, []);
  assert.deepEqual(await tiny.prefix("", 0), []);
  assert.deepEqual(await lookupPrefix(tiny, "c", 0, ["chuo"]), []);
  assert.equal(tiny.stats.requests, 0);
  assert.equal(names.stats.requests, 0);

  for (const ask of [
    () => tiny.search("tokyo", { limit: -1 }),
    () => tiny.lookup("c", -1),
    () => tiny.complete("o", -1),
    () => tiny.completeDocs("o", -1),
    () => tiny.prefix("c", -1),
    () => lookupPrefix(tiny, "c", -1),
    () => tiny.search("tokyo", { any: true, probe: -1 }),
  ]) {
    await assert.rejects(ask(), RangeError);
  }
  // A completion has no "every" to give for null.
  await assert.rejects(tiny.complete("o", null), TypeError);
  assert.equal(tiny.stats.requests, 0);

  // What the options refuse is refused all the same.
  const dict = await fixture("dict");
  await assert.rejects(dict.search("東京都", { limit: 0, phrase: true }), MokujiError);
});

test("a collection asked for nothing reads nothing, and refuses a negative limit", async () => {
  const collection = await MokujiCollection.of(
    [await fixture("names"), await fixture("names-delta")],
    parseManifest(await readFile(`${FIXTURES}collection.json`, "utf8")),
  );
  collection.resetStats();
  const complete = await collection.complete("t", 0);
  assert.deepEqual([complete.hits, complete.consulted], [[], []]);
  const candidates = await collection.candidates("t", 0);
  assert.deepEqual([candidates.hits, candidates.consulted], [[], []]);
  const search = await collection.search("tokyo", 0);
  assert.deepEqual([search.hits, search.matched], [[], 0]);
  assert.equal(collection.stats.requests, 0);
  for (const ask of [
    () => collection.complete("t", -1),
    () => collection.candidates("t", -1),
    () => collection.search("tokyo", -1),
    () => collection.liveIn(0, "t", -1),
  ]) {
    await assert.rejects(ask(), RangeError);
  }
});

test("a region that leaves no segment answers nothing", async () => {
  // Every segment states a region and none is France's, so none is left: the
  // collection opens, and every question has the empty answer.
  const manifest = parseManifest(await readFile(`${FIXTURES}collection.json`, "utf8"));
  manifest.segments = manifest.segments.filter((s) => s.region);
  const delta = await fixtureBytes("names-delta");
  const collection = await MokujiCollection.open(manifest, () => bytesSource(delta), { countries: ["FR"] });
  assert.equal(collection.segments.length, 0);
  assert.equal(collection.normalize("Tokyo"), "Tokyo");
  assert.deepEqual((await collection.complete("Tokyo")).hits, []);
  assert.deepEqual((await collection.candidates("Tokyo")).hits, []);
  const search = await collection.search("Tokyo");
  assert.deepEqual([search.terms, search.matched], [["Tokyo"], 0]);
});

test("lookupPrefix: the longest reading is the longest in characters", async () => {
  // `𠀀𠀁` is two characters and four UTF-16 units; `丁目番` is three of
  // each. The longer in characters is the one the fallback takes.
  const builder = new MokujiBuilder();
  for (const term of ["丁目番", "𠀀𠀁"]) {
    builder.addDocument(term);
  }
  builder.addPosting("丁目番", 0);
  builder.addPosting("𠀀𠀁", 1);
  const index = await MokujiIndex.open(
    bytesSource(
      await builder.finish(
        encodeMetadata({ generation: 1, sources: [{ contentHash: "sha2-256:" + "0".repeat(64) }], tokenizerId: "identity" }),
      ),
    ),
  );
  const hits = await lookupPrefix(index, "丁目番地Z", 10, ["𠀀𠀁Z", "丁目番Z"]);
  assert.deepEqual(hits.map((h) => [h.term, h.match]), [["丁目番", "within"]]);
});

test("a country is two letters in either case", async () => {
  // `jp` is `JP`, rather than a code no region states, which would leave out
  // every segment that states one.
  const manifest = parseManifest(await readFile(`${FIXTURES}collection.json`, "utf8"));
  const bytes = {};
  for (const s of manifest.segments) bytes[s.path] = await fixtureBytes(s.path.replace(/\.mokuji$/, ""));
  const sourceFor = (path) => bytesSource(bytes[path]);
  const lower = await MokujiCollection.open(manifest, sourceFor, { countries: ["jp"] });
  assert.equal(lower.segments.length, 2);
  for (const code of ["JPN", "J", "1P", "日本", ""]) {
    await assert.rejects(MokujiCollection.open(manifest, sourceFor, { countries: [code] }), RangeError, code);
  }
});
