// The morph-dict and morph-matrix profiles (PROFILES.md, Candidates): their
// parameters, as a reader checks them before reading anything else.
/** The dictionary's profile. A candidate, not yet registered. */
export const PROFILE = "morph-dict";
/** The connection matrix's profile, in a file of its own. A candidate. */
export const MATRIX_PROFILE = "morph-matrix";
/** A file this engine cannot read, or a payload not in the profile's form. */
export class MorphError extends Error {
    constructor(message) {
        super(message);
        this.name = "MorphError";
    }
}
/** The most character categories a header may have (PROFILES.md): a
 * character's categories are a bit each, and MeCab's tables have about a
 * dozen. The writer refuses more, as the reader does. */
export const MAX_CATEGORIES = 1024;
const uint = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
// The tokenizer and the payload codec the profiles name are not checked
// here, as routing's are not: a payload not in the profile's JSON is
// refused when it is read, and a term is only ever looked up exactly.
function reader(index, profile) {
    if (index.profile?.id !== profile) {
        throw new MorphError(`the file follows ${index.profile ? `the profile ${index.profile.id}` : "no profile"}, not ${profile}`);
    }
    const p = index.profile.params;
    return (key, least) => {
        const value = p[key];
        if (!uint(value) || value < least)
            throw new MorphError(`the file's ${profile} parameters are not usable: ${key}`);
        return value;
    };
}
/** The parameters of a file that follows morph-dict, or a MorphError saying
 * why it cannot be read: another profile, parameters missing or out of
 * range, or a document count other than `surfaces + 1`. Parameters the
 * profile does not name are ignored. */
export function paramsOf(index) {
    const read = reader(index, PROFILE);
    const params = { surfaces: read("surfaces", 1), maxLength: read("max-length", 1), maxGroup: read("max-group", 1) };
    if (index.numDocs !== params.surfaces + 1) {
        throw new MorphError(`the file has ${index.numDocs} documents, not surfaces + 1`);
    }
    return params;
}
/** The parameters of a file that follows morph-matrix, as `paramsOf` checks
 * a dictionary's: one document a tile, `columns` defaulting to left-size. */
export function matrixParamsOf(index) {
    const read = reader(index, MATRIX_PROFILE);
    const leftSize = read("left-size", 1);
    const rightSize = read("right-size", 1);
    const columns = index.profile.params["columns"] === undefined ? leftSize : read("columns", 1);
    if (columns > leftSize)
        throw new MorphError("the file's morph-matrix parameters are not usable: columns");
    const tilesPerRow = Math.ceil(leftSize / columns);
    if (index.numDocs !== rightSize * tilesPerRow) {
        throw new MorphError(`the file has ${index.numDocs} documents, not right-size × ⌈left-size / columns⌉`);
    }
    return { leftSize, rightSize, columns, tilesPerRow };
}
