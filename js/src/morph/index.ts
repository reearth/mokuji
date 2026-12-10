// `mokuji/morph`: morphological analysis over a dictionary in a Mokuji file
// of the morph-dict profile (PROFILES.md, Candidates), read by range
// requests, and the writer of such files. An engine (CONTRIBUTING.md,
// Engines): in TypeScript only, and experimental, outside the package's
// version promises.

export { MATRIX_PROFILE, MorphError, PROFILE, matrixParamsOf, paramsOf } from "./profile.js";
export type { DictionaryParams, MatrixParams } from "./profile.js";
export { MorphDictionary } from "./split.js";
export type { Morpheme } from "./split.js";
export { leftOrder, writeDictionary, writeMatrix } from "./write.js";
export type { CategoryInput, DictionaryInput, EntryInput, MatrixInput, SurfaceEntryInput } from "./write.js";
