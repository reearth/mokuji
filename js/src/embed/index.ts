// `mokuji/embed`: a text turned into a vector by a static embedding model in a
// Mokuji file of the static-embedding profile candidate (PROFILES.md), reading
// only the pieces the text could hold, by range requests; and the writer of
// such files. An engine (CONTRIBUTING.md, Engines): in TypeScript only for
// now, and experimental, outside the package's version promises until its
// README section says otherwise.

export { StaticEmbedding } from "./embed.js";
export type { Token } from "./embed.js";
export { EmbedError, MAX_LENGTH, PROFILE, decodePiece, decodeScores, paramsOf, vectorBytes } from "./profile.js";
export type { EmbeddingParams, Piece, Quantization } from "./profile.js";
export { writeEmbedding } from "./write.js";
export type { AddedInput, EmbeddingInput, Normalizer, PieceInput, Prepend } from "./write.js";
