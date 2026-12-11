// `mokuji/grid`: a value at a point, interpolated bilinearly, over a regular
// grid in a Mokuji file of the grid-tiles profile candidate (PROFILES.md),
// reading the one tile the point falls in by a range request; and the writer
// of such files. An engine (CONTRIBUTING.md, Engines): in TypeScript only for
// now, and experimental, outside the package's version promises until its
// README section says otherwise.

export { GridTiles, TILES_KEPT } from "./grid.js";
export type { Tile } from "./grid.js";
export { ENCODING, GridError, MAX_SCALE, PROFILE, decodeTile, encodeTile, paramsOf } from "./profile.js";
export type { GridParams } from "./profile.js";
export { writeGrid } from "./write.js";
export type { GridInput } from "./write.js";
