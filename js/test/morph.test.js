import assert from "node:assert/strict";
import { test } from "node:test";
import { MokujiIndex } from "../dist/index.js";
import { MorphError, matrixParamsOf, paramsOf, writeDictionary, writeMatrix } from "../dist/morph/index.js";

const META = { sources: [{ contentHash: "sha2-256:" + "0".repeat(64) }] };
const open = (bytes) => MokujiIndex.open(new Blob([bytes]));

/** Three right IDs by two left IDs, so that a matrix written on its side
 * would show: row r, column l is 10r + l. */
const MATRIX = { leftSize: 2, rightSize: 3, matrix: [0, 1, 10, 11, 20, 21], metadata: META };

const DICTIONARY = {
  entries: [
    { surface: "東京", left: 1, right: 2, cost: 100, pos: "名詞,固有名詞,地域,一般", extra: ["東京", "トウキョウ"] },
    { surface: "東", left: 1, right: 1, cost: 300, pos: "名詞,一般,*,*" },
    { surface: "京", left: 1, right: 1, cost: 400, pos: "名詞,一般,*,*" },
    { surface: "東京", left: 1, right: 1, cost: 200, pos: "名詞,一般,*,*" },
  ],
  categories: [
    { name: "DEFAULT", invoke: false, group: true, length: 0 },
    { name: "SPACE", invoke: false, group: true, length: 0 },
    { name: "KANJI", invoke: false, group: false, length: 2 },
  ],
  ranges: [
    [0x20, 0x20, [1]],
    [0x4e00, 0x9fa5, [2]],
  ],
  unknown: [
    [{ left: 1, right: 1, cost: 5000, pos: "記号,一般,*,*" }],
    [{ left: 1, right: 1, cost: 9000, pos: "記号,空白,*,*" }],
    [{ left: 1, right: 2, cost: 9000, pos: "名詞,一般,*,*" }],
  ],
  docsPerPayloadBlock: 2,
  metadata: META,
};

test("a dictionary is its words bound to its matrix, a row a document", async () => {
  const matrixBytes = await writeMatrix(MATRIX);
  const matrix = await open(matrixBytes);
  assert.deepEqual(matrixParamsOf(matrix), { leftSize: 2, rightSize: 3 });
  assert.deepEqual((await matrix.payloadSpan([0, 1, 2])).map((r) => JSON.parse(r)), [[0, 1], [10, 11], [20, 21]]);
  assert.deepEqual((await matrix.exactMany(["0", "2", "3"])).map((e) => e?.termId ?? null), [0, 2, null]);

  const dict = await open(await writeDictionary(DICTIONARY, matrixBytes));
  assert.ok(dict.boundTo(matrix));
  assert.deepEqual(paramsOf(dict), { surfaces: 3, maxLength: 2, maxGroup: 24 });

  // Surfaces by their bytes, each a document holding its entries in the
  // order given, parts of speech numbered in code point order.
  const [kyo, higashi, tokyo] = await dict.exactMany(["京", "東", "東京"]);
  assert.deepEqual([kyo.termId, higashi.termId, tokyo.termId], [0, 1, 2]);
  const header = JSON.parse((await dict.payloadSpan([3]))[0]);
  assert.deepEqual(header.pos, ["名詞,一般,*,*", "名詞,固有名詞,地域,一般", "記号,一般,*,*", "記号,空白,*,*"]);
  assert.deepEqual(JSON.parse((await dict.payloadSpan([2]))[0]), [
    [1, 2, 100, 1, "東京", "トウキョウ"],
    [1, 1, 200, 0],
  ]);
  assert.deepEqual(header.categories[2], ["KANJI", false, false, 2]);
  assert.deepEqual(header.ranges[0], [0x20, 0x20, [1]]);
  assert.deepEqual(header.unknown[2], [[1, 2, 9000, 0]]);
});

test("the files do not depend on the order surfaces and parts of speech came in", async () => {
  const matrixBytes = await writeMatrix(MATRIX);
  const a = await writeDictionary(DICTIONARY, matrixBytes);
  // Surfaces moved, a surface's own entries kept in their order.
  const [tokyo1, higashi, kyo, tokyo2] = DICTIONARY.entries;
  const b = await writeDictionary({ ...DICTIONARY, entries: [kyo, tokyo1, higashi, tokyo2] }, matrixBytes);
  assert.deepEqual(b, a);
});

test("the build parameters say the block size, whatever the caller's say", async () => {
  const meta = { ...META, generatorParams: { docs_per_payload_block: 999, note: 1 } };
  const dict = await open(await writeDictionary({ ...DICTIONARY, metadata: meta }, await writeMatrix({ ...MATRIX, metadata: meta })));
  assert.equal(dict.meta.generator.params.docs_per_payload_block, 2);
  assert.equal(dict.meta.generator.params.note, 1);
});

test("what the writer's own reader would refuse is not written", async () => {
  const matrixBytes = await writeMatrix(MATRIX);
  const refused = (input) => assert.rejects(writeDictionary({ ...DICTIONARY, ...input }, matrixBytes), MorphError);
  const word = DICTIONARY.entries[0];
  await refused({ entries: [{ ...word, left: 0.5 }] });
  await refused({ entries: [{ ...word, surface: "\ud800" }] });
  await refused({ entries: [{ ...word, extra: [Infinity] }] });
  await refused({ entries: [] });
  await refused({ maxGroup: 1.5 });
  await refused({ maxGroup: Infinity });
  await refused({ ranges: [[0x20, 0x110000, [1]]] });
  await refused({ ranges: [[0x20, 0x20, [0.5]]] });
  await refused({ ranges: [[0x20, 0x20, [1, 1]]] });
  await refused({ ranges: [[0x20, 0x20, [1], "x"]] });
  await refused({ ranges: [[0x20, 0x20, 1]] });
  await refused({ unknown: [...DICTIONARY.unknown.slice(0, 2), [null]] });
  await refused({ categories: DICTIONARY.categories.map((c) => ({ ...c, length: NaN })) });
  await refused({ categories: DICTIONARY.categories.map((c) => ({ ...c, name: "X" })) });
  await refused({ unknown: [...DICTIONARY.unknown.slice(0, 2), []] });
  await assert.rejects(writeMatrix({ ...MATRIX, docsPerPayloadBlock: 0 }), MorphError);
});

test("a dictionary is not bound to another matrix", async () => {
  const dict = await open(await writeDictionary(DICTIONARY, await writeMatrix(MATRIX)));
  const other = await open(await writeMatrix({ ...MATRIX, matrix: [9, 9, 9, 9, 9, 9] }));
  assert.equal(dict.boundTo(other), false);
});

test("what cannot be written is refused", async () => {
  const matrixBytes = await writeMatrix(MATRIX);
  await assert.rejects(writeMatrix({ ...MATRIX, matrix: [0, 1, 2] }), MorphError);
  await assert.rejects(writeMatrix({ ...MATRIX, matrix: [0, 1, 2, 3, 4, 2 ** 31] }), MorphError);
  // Left ID 2 of a matrix with two.
  const outside = { ...DICTIONARY, entries: [{ surface: "東", left: 2, right: 0, cost: 0, pos: "名詞" }] };
  await assert.rejects(writeDictionary(outside, matrixBytes), MorphError);
  await assert.rejects(writeDictionary({ ...DICTIONARY, unknown: [DICTIONARY.unknown[0]] }, matrixBytes), MorphError);
  // A matrix file that is not one.
  await assert.rejects(writeDictionary(DICTIONARY, await writeDictionary(DICTIONARY, matrixBytes)), MorphError);
});

test("a file of another profile, or whose documents do not add up, is not read", async () => {
  const matrix = await open(await writeMatrix(MATRIX));
  assert.throws(() => paramsOf(matrix), MorphError);
  const dict = await open(await writeDictionary(DICTIONARY, await writeMatrix(MATRIX)));
  assert.throws(() => matrixParamsOf(dict), MorphError);
});
