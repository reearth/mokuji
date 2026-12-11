import assert from "node:assert/strict";
import { test } from "node:test";
import { MokujiBuilder, MokujiIndex, encodeMetadata } from "../dist/index.js";
import { MorphDictionary, MorphError, leftOrder, matrixParamsOf, paramsOf, writeDictionary, writeMatrix } from "../dist/morph/index.js";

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

test("a matrix in tiles is a tile of a row a document, the last of a row the rest", async () => {
  const matrix = await open(await writeMatrix({ leftSize: 3, rightSize: 2, matrix: [0, 1, 2, 10, 11, 12], columns: 2, metadata: META }));
  assert.deepEqual(matrixParamsOf(matrix), { leftSize: 3, rightSize: 2, columns: 2, tilesPerRow: 2 });
  assert.deepEqual((await matrix.payloadSpan([0, 1, 2, 3])).map((t) => JSON.parse(t)), [[0, 1], [2], [10, 11], [12]]);
});

test("a dictionary is its words bound to its matrix, a row a document", async () => {
  const matrixBytes = await writeMatrix(MATRIX);
  const matrix = await open(matrixBytes);
  assert.deepEqual(matrixParamsOf(matrix), { leftSize: 2, rightSize: 3, columns: 2, tilesPerRow: 1 });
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
  await refused({ ranges: [[0x20, 0xffff, [1]]] });
  await refused({ ranges: [[0x20, 0x20, [0.5]]] });
  await refused({ ranges: [[0x20, 0x20, [1, 1]]] });
  await refused({ ranges: [[0x20, 0x20, [1], "x"]] });
  await refused({ ranges: [[0x20, 0x20, 1]] });
  await refused({ unknown: [...DICTIONARY.unknown.slice(0, 2), [null]] });
  await refused({ categories: DICTIONARY.categories.map((c) => ({ ...c, length: NaN })) });
  await refused({ categories: DICTIONARY.categories.map((c) => ({ ...c, name: "X" })) });
  await refused({ unknown: [...DICTIONARY.unknown.slice(0, 2), []] });
  // The reader takes at most 1024 categories.
  const many = (n) => ({
    categories: Array.from({ length: n }, (_, i) => ({ name: `C${i}`, invoke: false, group: false, length: 1 })),
    unknown: Array.from({ length: n }, () => DICTIONARY.unknown[0]),
  });
  await refused(many(1025));
  await open(await writeDictionary({ ...DICTIONARY, ...many(1024) }, matrixBytes));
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
  await assert.rejects(writeMatrix({ ...MATRIX, columns: 0 }), MorphError);
  await assert.rejects(writeMatrix({ ...MATRIX, columns: 3 }), MorphError);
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

// --- splitting ----------------------------------------------------------------

/** A dictionary of `words`, [surface, cost] or [surface, cost, pos], over a
 * matrix that costs nothing but what `matrix` says, with the categories
 * DEFAULT, SPACE (U+0020 and U+3000), ALPHA (a–z: grouping, no lengths),
 * KANJI (漢字語: lengths to 2, no grouping) and DIGIT (0–9: grouping,
 * always unknown), each unknown word costing 1000. */
async function analyzer(words, { maxGroup, matrix = [0, 0, 0, 0], columns } = {}) {
  const matrixBytes = await writeMatrix({ leftSize: 2, rightSize: 2, matrix, columns, metadata: META });
  const unk = (pos) => [{ left: 1, right: 1, cost: 1000, pos }];
  const bytes = await writeDictionary(
    {
      entries: words.map(([surface, cost, pos = "名詞"]) => ({ surface, left: 1, right: 1, cost, pos })),
      categories: [
        { name: "DEFAULT", invoke: false, group: true, length: 0 },
        { name: "SPACE", invoke: false, group: true, length: 0 },
        { name: "ALPHA", invoke: false, group: true, length: 0 },
        { name: "KANJI", invoke: false, group: false, length: 2 },
        { name: "DIGIT", invoke: true, group: true, length: 0 },
      ],
      ranges: [
        // U+0000 is ALPHA, so that a character past U+FFFE, which takes its
        // categories, shows it.
        [0x00, 0x00, [2]],
        [0x20, 0x20, [1]],
        [0x3000, 0x3000, [1]],
        [0x61, 0x7a, [2]],
        [0x6f22, 0x6f22, [3]],
        [0x5b57, 0x5b57, [3]],
        [0x8a9e, 0x8a9e, [3]],
        [0x30, 0x39, [4]],
      ],
      unknown: [unk("記号"), unk("空白"), unk("英字"), unk("漢字"), unk("数")],
      ...(maxGroup ? { maxGroup } : {}),
      docsPerPayloadBlock: 2,
      metadata: META,
    },
    matrixBytes,
  );
  return MorphDictionary.open(new Blob([bytes]), new Blob([matrixBytes]));
}
const surfaces = (words) => words.map((w) => w.surface);

test("a split is the path of least cost", async () => {
  const dict = await analyzer([
    ["にわ", 10],
    ["に", 10],
    ["わ", 10],
    ["にわとり", 15],
    ["とり", 10],
  ]);
  assert.deepEqual(surfaces(await dict.split("にわとり")), ["にわとり"]);
  const words = await dict.split("にわに");
  assert.deepEqual(surfaces(words), ["にわ", "に"]);
  assert.deepEqual(
    words.map((w) => [w.start, w.end, w.pos, w.unknown]),
    [
      [0, 2, "名詞", false],
      [2, 3, "名詞", false],
    ],
  );
  assert.deepEqual(await dict.split(""), []);
});

test("connection costs count, the matrix's row the earlier word's right ID", async () => {
  // Right ID 1 then left ID 1 costs 100: two words cost more than one.
  const dict = await analyzer(
    [
      ["にわ", 10],
      ["に", 1],
      ["わ", 1],
    ],
    { matrix: [0, 0, 0, 100] },
  );
  assert.deepEqual(surfaces(await dict.split("にわ")), ["にわ"]);
});

test("a matrix in tiles splits as one in rows, and reads only the tiles it needs", async () => {
  const words = [
    ["にわ", 10],
    ["に", 1],
    ["わ", 1],
  ];
  const dict = await analyzer(words, { matrix: [0, 0, 0, 100], columns: 1 });
  assert.deepEqual(dict.matrixParams, { leftSize: 2, rightSize: 2, columns: 1, tilesPerRow: 2 });
  assert.deepEqual(surfaces(await dict.split("にわ")), ["にわ"]);
  // A text of one word: the start (right ID 0) to it (left ID 1), tile 1,
  // and it (right ID 1) to the end (left ID 0), tile 2; and no other.
  const one = await analyzer([["に", 1]], { matrix: [0, 0, 0, 100], columns: 1 });
  await one.split("に");
  // The tiles kept are those read: the two, not the row's others.
  assert.deepEqual([...one.tiles.keys()].sort(), [1, 2]);
});

/** A dictionary over a 3 × 3 matrix whose costs differ, of words whose left
 * IDs are 1 and 2, in tiles of `columns`; the left IDs renumbered by `order`
 * (`leftOrder`'s) if given, in the matrix and in every entry. */
async function threeByThree(columns, order = [0, 1, 2]) {
  const costs = [0, 5, 30, 0, 40, 1, 0, 2, 50]; // row r, column l
  const newId = [];
  order.forEach((old, i) => (newId[old] = i));
  const matrix = [];
  for (let r = 0; r < 3; r++) for (let i = 0; i < 3; i++) matrix.push(costs[r * 3 + order[i]]);
  const matrixBytes = await writeMatrix({ leftSize: 3, rightSize: 3, matrix, columns, metadata: META });
  const entry = (surface, left, right, cost, pos) => ({ surface, left: newId[left], right, cost, pos });
  const bytes = await writeDictionary(
    {
      entries: [
        entry("にわ", 1, 1, 60, "名詞"),
        entry("に", 2, 2, 10, "助詞"),
        entry("わ", 1, 1, 10, "名詞"),
        entry("わ", 2, 2, 10, "助詞"),
      ],
      // U+0020 a category of its own, or every character would be passed
      // over as a space is.
      categories: [
        { name: "DEFAULT", invoke: false, group: true, length: 0 },
        { name: "SPACE", invoke: false, group: true, length: 0 },
      ],
      ranges: [[0x20, 0x20, [1]]],
      unknown: [[{ left: newId[2], right: 2, cost: 1000, pos: "記号" }], [{ left: newId[1], right: 1, cost: 1000, pos: "空白" }]],
      metadata: META,
    },
    matrixBytes,
  );
  return MorphDictionary.open(new Blob([bytes]), new Blob([matrixBytes]));
}
const split = async (dict, text) => (await dict.split(text)).map((w) => `${w.surface}/${w.pos}`);

test("a left ID in a row's last tile, shorter than the rest, is read", async () => {
  const rows = await threeByThree(3);
  const tiles = await threeByThree(2);
  assert.equal(tiles.matrixParams.tilesPerRow, 2);
  for (const text of ["にわ", "わに", "にわわ", "x"]) assert.deepEqual(await split(tiles, text), await split(rows, text));
  // The start to に (left 2, the last tile) 30 + 10, then わ as 名詞 2 + 10:
  // 52, against 65 for にわ and 100 for わ as 助詞.
  assert.deepEqual(await split(tiles, "にわ"), ["に/助詞", "わ/名詞"]);
});

test("renumbered by leftOrder, a dictionary splits as before", async () => {
  const order = leftOrder([0, 1, 5]);
  assert.deepEqual(order, [0, 2, 1]);
  const before = await threeByThree(3);
  const after = await threeByThree(1, order);
  for (const text of ["にわ", "わに", "にわわ", "x", "にxわ"]) assert.deepEqual(await split(after, text), await split(before, text));
});

test("a matrix whose tiles do not add up is not read", async () => {
  const tiled = (params, docs) => {
    const b = new MokujiBuilder({ docsPerPayloadBlock: 1 });
    for (let d = 0; d < docs; d++) b.addPosting(String(d), b.addDocument("[0]"));
    return b.finish(encodeMetadata({ ...META, tokenizerId: "identity", profile: { id: "morph-matrix", params } }));
  };
  const read = async (params, docs) => matrixParamsOf(await open(await tiled(params, docs)));
  assert.deepEqual(await read({ "left-size": 3, "right-size": 2, columns: 2 }, 4), { leftSize: 3, rightSize: 2, columns: 2, tilesPerRow: 2 });
  await assert.rejects(read({ "left-size": 3, "right-size": 2, columns: 2 }, 2), MorphError);
  await assert.rejects(read({ "left-size": 3, "right-size": 2, columns: 4 }, 2), MorphError);
  await assert.rejects(read({ "left-size": 3, "right-size": 2, columns: 0 }, 6), MorphError);
});

test("the connections of a split are the pairs its search costs", async () => {
  const dict = await analyzer([
    ["にわ", 10],
    ["に", 1],
    ["わ", 1],
  ]);
  const pairs = await dict.connections("にわ");
  assert.deepEqual(
    [...pairs].map(([r, ls]) => [r, [...ls].sort()]),
    [
      [0, [1]],
      [1, [0, 1]],
    ],
  );
  assert.equal((await dict.connections("")).size, 0);
});

test("left IDs are numbered most used first, 0 kept first", () => {
  assert.deepEqual(leftOrder([0, 5, 9, 5, 0]), [0, 2, 1, 3, 4]);
  assert.deepEqual(leftOrder([100]), [0]);
  assert.throws(() => leftOrder([]), MorphError);
});

test("equal costs go to the word connected last, as MeCab's", async () => {
  // あい|う and あ|いう cost the same; of the words ending at the end, う was
  // connected after いう, from a later position.
  const dict = await analyzer([
    ["あい", 10],
    ["う", 10],
    ["あ", 10],
    ["いう", 10],
  ]);
  assert.deepEqual(surfaces(await dict.split("あいう")), ["あい", "う"]);
  // Two entries of one surface at one cost: connected in the reverse of
  // their order, so the first is connected last.
  const two = await analyzer([
    ["あ", 10, "一"],
    ["あ", 10, "二"],
  ]);
  assert.deepEqual((await two.split("あ")).map((w) => w.pos), ["一"]);
});

test("unknown words: groups, lengths, and the one character", async () => {
  const dict = await analyzer([["is", 10]]);
  // A grouping category makes one word of a run, where no word starts.
  assert.deepEqual(surfaces(await dict.split("this")), ["this"]);
  // A word starts there, so no unknown word is made: is, then "is" is.
  assert.deepEqual(surfaces(await dict.split("isis")), ["is", "is"]);
  // Lengths to 2 and no group: 漢字|語 and 漢|字語 cost the same, and 語 was
  // connected last.
  const words = await dict.split("漢字語");
  assert.deepEqual(surfaces(words), ["漢字", "語"]);
  assert.ok(words.every((w) => w.unknown && w.pos === "漢字"));
  // Always making unknown words: the group of digits, beside any word.
  const digits = await analyzer([["1", 10]]);
  assert.deepEqual(surfaces(await digits.split("123")), ["123"]);
});

test("a group longer than max-group is not made, and the one character is", async () => {
  // The chain after a is 2 long, past a max-group of 1: no group, and ALPHA
  // makes no word by length, so a alone. The chain after b is 1 long.
  const one = await analyzer([["ん", 10]], { maxGroup: 1 });
  assert.deepEqual(surfaces(await one.split("abc")), ["a", "bc"]);
});

test("spaces are passed over, at the start, between words and at the end", async () => {
  const dict = await analyzer([
    ["に", 10],
    ["わ", 10],
  ]);
  const words = await dict.split(" に　 わ  ");
  assert.deepEqual(surfaces(words), ["に", "わ"]);
  assert.deepEqual(
    words.map((w) => [w.start, w.end]),
    [
      [1, 2],
      [4, 5],
    ],
  );
  assert.deepEqual(await dict.split("   "), []);
});

test("a character past U+FFFE has U+0000's categories, as in MeCab", async () => {
  const dict = await analyzer([["に", 10]]);
  // 𠮷 and 😀 are ALPHA, as U+0000 is, which groups: one unknown word of
  // both, and of the a after them; ん, in no range, is DEFAULT.
  const words = await dict.split("に𠮷😀aん");
  assert.deepEqual(surfaces(words), ["に", "𠮷😀a", "ん"]);
  assert.deepEqual(
    words.map((w) => w.pos),
    ["名詞", "英字", "記号"],
  );
  assert.deepEqual([words[1].start, words[1].end], [1, 4]);
});

test("a dictionary not bound to the matrix it is opened with is refused", async () => {
  const dict = await open(await writeDictionary(DICTIONARY, await writeMatrix(MATRIX)));
  const other = await open(await writeMatrix({ ...MATRIX, matrix: [9, 9, 9, 9, 9, 9] }));
  assert.throws(() => new MorphDictionary(dict, other), MorphError);
});

test("a split keeps the words it looked up, though another clears what is kept meanwhile", async () => {
  const dict = await analyzer([
    ["にわ", 10],
    ["に", 10],
    ["わ", 10],
  ]);
  // にわ, に and わ looked up and kept: three substrings.
  assert.deepEqual(surfaces(await dict.split("にわ")), ["にわ"]);
  // A bound the cache is at, not past, so that the split of にわに finds
  // them kept and reads only にわに and わに; its lookups held until the
  // other split has started.
  dict.surfacesKept = 3;
  let release;
  const held = new Promise((r) => (release = r));
  const exactMany = dict.index.exactMany.bind(dict.index);
  dict.index.exactMany = async (terms) => {
    const found = await exactMany(terms);
    await held;
    return found;
  };
  const first = dict.split("にわに");
  await new Promise((r) => setImmediate(r));
  // Past the bound now: the other split starts the cache again.
  dict.surfacesKept = 0;
  const other = dict.split("とり");
  await new Promise((r) => setImmediate(r));
  release();
  // Not にわに as one unknown word, as it would be had the split looked for
  // にわ and に in the cache the other cleared.
  assert.deepEqual(surfaces(await first), ["にわ", "に"]);
  assert.deepEqual(surfaces(await other), ["とり"]);
});
