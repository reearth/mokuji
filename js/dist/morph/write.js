// The writers of morph-matrix and morph-dict files (PROFILES.md,
// Candidates): a MeCab-style dictionary, already parsed, as two files, its
// connection matrix a tile of a row a document, and its words a surface a
// document, bound to the matrix. Two files, because the one wants a payload
// block a tile and the other many surfaces a block, and a file has one block
// size.
// Parsing a dictionary's own files is the caller's, so that the engine is
// bound to no one dictionary's format.
import { MokujiIndex } from "../mokuji.js";
import { MokujiBuilder, encodeMetadata, writeParams } from "../writer.js";
import { MATRIX_PROFILE, MAX_CATEGORIES, MorphError, PROFILE, matrixParamsOf } from "./profile.js";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
function compareBytes(a, b) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++)
        if (a[i] !== b[i])
            return a[i] - b[i];
    return a.length - b.length;
}
const isCost = (v) => Number.isInteger(v) && v >= -(2 ** 31) && v < 2 ** 31;
const isUint = (v) => Number.isSafeInteger(v) && v >= 0;
const isBelow = (v, n) => isUint(v) && v < n;
async function sha256(bytes) {
    if (!globalThis.crypto?.subtle)
        throw new MorphError("hashing the matrix file needs WebCrypto (crypto.subtle)");
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
    return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}
/** The build parameters, which say how the file was laid out; the caller's
 * own come first, so that they cannot misstate the block size. Routing's
 * writers let the caller's win; these do not, since the block size is what a
 * rebuild has to repeat. */
const generator = (metadata, docsPerPayloadBlock) => ({
    ...(metadata.generatorParams ?? {}),
    ...writeParams({ docsPerPayloadBlock }),
});
/** A numbering of the left IDs, most used first: `counts[l]` is how often
 * left ID `l` is wanted, as `MorphDictionary.connections` gives them over a
 * corpus, and the result's `i`-th is the ID that becomes `i`. 0, the start's
 * and the end's, stays 0; equal counts keep their order. The caller
 * renumbers the matrix's columns and every entry's left ID by it, for both
 * files. */
export function leftOrder(counts) {
    if (counts.length < 1)
        throw new MorphError("there are no left IDs to number");
    const rest = Array.from({ length: counts.length - 1 }, (_, i) => i + 1);
    rest.sort((a, b) => counts[b] - counts[a] || a - b);
    return [0, ...rest];
}
/** A morph-matrix file holding `input`'s connection costs, a tile of a row a
 * document. */
export async function writeMatrix(input) {
    const { leftSize, rightSize, matrix } = input;
    const refuse = (what) => {
        throw new MorphError(`the matrix cannot be written: ${what}`);
    };
    if (!(isUint(leftSize) && leftSize >= 1 && isUint(rightSize) && rightSize >= 1)) {
        refuse("left-size and right-size are at least 1");
    }
    if (matrix.length !== leftSize * rightSize)
        refuse("the matrix is not right-size rows of left-size");
    const columns = input.columns ?? leftSize;
    if (!(isUint(columns) && columns >= 1 && columns <= leftSize))
        refuse("columns is from 1 to left-size");
    const docsPerPayloadBlock = input.docsPerPayloadBlock ?? 1;
    if (!(isUint(docsPerPayloadBlock) && docsPerPayloadBlock >= 1))
        refuse("documents per payload block is at least 1");
    const builder = new MokujiBuilder({ docsPerPayloadBlock });
    // A file has at least one term, so each tile is its own, its document ID
    // in decimal padded to one width: the terms ascend as the tiles do, and
    // each names the one document whose ID is its own.
    const tilesPerRow = Math.ceil(leftSize / columns);
    const width = String(rightSize * tilesPerRow - 1).length;
    for (let r = 0; r < rightSize; r++) {
        for (let k = 0; k < tilesPerRow; k++) {
            const first = k * columns;
            const costs = Array.from({ length: Math.min(columns, leftSize - first) }, (_, i) => matrix[r * leftSize + first + i]);
            if (!costs.every(isCost))
                refuse("a connection cost is not a 32-bit integer");
            const d = builder.addDocument(JSON.stringify(costs));
            builder.addPosting(String(d).padStart(width, "0"), d);
        }
    }
    const metadata = input.metadata;
    return builder.finish(encodeMetadata({
        ...metadata,
        generatorParams: generator(metadata, docsPerPayloadBlock),
        tokenizerId: "identity",
        profile: { id: MATRIX_PROFILE, params: { "left-size": leftSize, "right-size": rightSize, columns } },
    }));
}
/** A morph-dict file holding `input`'s words, bound to `matrixFile`, the
 * morph-matrix file of the same dictionary, whose sizes its context IDs are
 * checked against. */
export async function writeDictionary(input, matrixFile) {
    const { categories, ranges, unknown } = input;
    const refuse = (what) => {
        throw new MorphError(`the dictionary cannot be written: ${what}`);
    };
    const matrixIndex = await MokujiIndex.open(new Blob([new Uint8Array(matrixFile)]));
    const { leftSize, rightSize } = matrixParamsOf(matrixIndex);
    if (matrixIndex.digest === null)
        refuse("the matrix file has no digest to bind to");
    if (categories.length === 0)
        refuse("there is no default category");
    if (categories.length > MAX_CATEGORIES)
        refuse(`there are more than ${MAX_CATEGORIES} categories`);
    for (const c of categories) {
        if (typeof c.name !== "string" || typeof c.invoke !== "boolean" || typeof c.group !== "boolean" || !isUint(c.length)) {
            refuse("a category is not a name, two booleans and a length");
        }
    }
    if (new Set(categories.map((c) => c.name)).size !== categories.length)
        refuse("two categories have one name");
    if (!Array.isArray(ranges))
        refuse("the ranges are not an array");
    for (const range of ranges) {
        if (!Array.isArray(range) || range.length !== 3)
            refuse("a range is not a first, a last and its categories");
        const [first, last, cats] = range;
        if (!(isBelow(first, 0xffff) && isBelow(last, 0xffff) && first <= last))
            refuse("a range is not of code points to U+FFFE, first to last");
        if (!Array.isArray(cats) || cats.length === 0 || !cats.every((c) => isBelow(c, categories.length))) {
            refuse("a range names no category, or one that does not exist");
        }
        if (new Set(cats).size !== cats.length)
            refuse("a range names a category twice");
    }
    if (!Array.isArray(unknown) || unknown.length !== categories.length)
        refuse("not every category has its unknown-word entries");
    if (unknown.some((list) => !Array.isArray(list) || list.length === 0))
        refuse("a category has no unknown-word entry");
    const maxGroup = input.maxGroup ?? 24;
    if (!(isUint(maxGroup) && maxGroup >= 1))
        refuse("max-group is at least 1");
    const docsPerPayloadBlock = input.docsPerPayloadBlock ?? 64;
    if (!(isUint(docsPerPayloadBlock) && docsPerPayloadBlock >= 1))
        refuse("documents per payload block is at least 1");
    if (input.entries.length === 0)
        refuse("there are no words");
    // Parts of speech, numbered in the order of their bytes, so that the
    // header does not depend on the order the entries came in.
    const all = [...input.entries, ...unknown.flat()];
    if (!all.every((e) => typeof e === "object" && e !== null && typeof e.pos === "string"))
        refuse("an entry has no part of speech as text");
    const posNames = [...new Set(all.map((e) => e.pos))]
        .map((p) => ({ p, bytes: encoder.encode(p) }))
        .sort((a, b) => compareBytes(a.bytes, b.bytes))
        .map(({ p }) => p);
    const posOf = new Map(posNames.map((p, i) => [p, i]));
    const row = (e) => {
        if (!(isBelow(e.left, leftSize) && isBelow(e.right, rightSize)))
            refuse("a context ID is not one the matrix has");
        if (!isCost(e.cost))
            refuse("a word cost is not a 32-bit integer");
        const extra = e.extra ?? [];
        if (!extra.every((v) => typeof v === "string" || Number.isFinite(v)))
            refuse("an application's value is not text or a finite number");
        return [e.left, e.right, e.cost, posOf.get(e.pos), ...extra];
    };
    // Surfaces in the order of their terms' bytes, each one document. A
    // surface that is not well-formed would be written as another's bytes.
    const bySurface = new Map();
    for (const e of input.entries) {
        if (typeof e.surface !== "string" || e.surface === "" || decoder.decode(encoder.encode(e.surface)) !== e.surface) {
            refuse("a surface is empty or not well-formed text");
        }
        const list = bySurface.get(e.surface);
        if (list)
            list.push(e);
        else
            bySurface.set(e.surface, [e]);
    }
    const surfaces = [...bySurface.keys()]
        .map((s) => ({ s, bytes: encoder.encode(s) }))
        .sort((a, b) => compareBytes(a.bytes, b.bytes));
    let maxLength = 1;
    const builder = new MokujiBuilder({ docsPerPayloadBlock });
    for (const { s, bytes } of surfaces) {
        maxLength = Math.max(maxLength, [...s].length);
        const d = builder.addDocument(JSON.stringify(bySurface.get(s).map(row)));
        builder.addPosting(bytes, d);
    }
    builder.addDocument(JSON.stringify({
        pos: posNames,
        categories: categories.map((c) => [c.name, c.invoke, c.group, c.length]),
        ranges,
        unknown: unknown.map((list) => list.map(row)),
    }));
    const metadata = input.metadata;
    return builder.finish(encodeMetadata({
        ...metadata,
        sources: [
            { contentHash: `sha2-256:${await sha256(matrixFile)}`, bound: { digest: matrixIndex.digest, length: matrixFile.length } },
            ...metadata.sources,
        ],
        generatorParams: generator(metadata, docsPerPayloadBlock),
        tokenizerId: "identity",
        profile: {
            id: PROFILE,
            params: { surfaces: surfaces.length, "max-length": maxLength, "max-group": maxGroup },
        },
    }));
}
