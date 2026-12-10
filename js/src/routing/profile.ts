// The graph-cells profile (PROFILES.md): its parameters, and the distance its
// `cost-per-km` is a bound over.

import type { MokujiIndex } from "../mokuji.js";

/** The profile's identifier in the registry. */
export const PROFILE = "graph-cells";

/** Longitude and latitude, in degrees. */
export type LonLat = [number, number];

/** The units an edge's cost may be in. */
export type CostUnit = "ds" | "dm";

/** A graph-cells file's parameters, as PROFILES.md names them. */
export interface GraphParams {
  /** The geohash length of each level's cells. */
  precisions: number[];
  /** The geohash length of each level's coarse cells, where few vertices
   * are: its precision where the level has none. */
  coarsePrecisions: number[];
  /** Each level's first document. */
  levelStarts: number[];
  /** The bits of a key that number a vertex within its cell. */
  localBits: number;
  /** Numbers a vertex takes in `n`. */
  vertexWidth: number;
  /** Numbers an edge takes in `e`. */
  edgeWidth: number;
  /** The unit of an edge's cost: tenths of a second, or decimetres. */
  cost: CostUnit;
  /** A lower bound on the cost of a kilometre as the crow flies, or null. */
  costPerKm: number | null;
}

/** A file this engine cannot search, or a payload not in the profile's form. */
export class RoutingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RoutingError";
  }
}

const uint = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const uints = (value: unknown): value is number[] => Array.isArray(value) && value.every(uint);

/** The parameters of a file that follows graph-cells, or a RoutingError
 * saying why it cannot be searched: another profile, or parameters missing or
 * out of range. Parameters the profile does not name are ignored. */
export function paramsOf(index: MokujiIndex): GraphParams {
  if (index.profile?.id !== PROFILE) {
    throw new RoutingError(`the file follows ${index.profile ? `the profile ${index.profile.id}` : "no profile"}, not ${PROFILE}`);
  }
  const p = index.profile.params;
  const refuse = (what: string): never => {
    throw new RoutingError(`the file's ${PROFILE} parameters are not usable: ${what}`);
  };
  const precisions = p["precisions"];
  if (!uints(precisions) || precisions.length < 1 || precisions.length > 10 || precisions.some((x) => x < 1 || x > 12)) {
    refuse("precisions");
  }
  const levelStarts = p["level-starts"];
  if (
    !uints(levelStarts) ||
    levelStarts.length !== (precisions as number[]).length ||
    levelStarts[0] !== 0 ||
    levelStarts.some((x, i) => i > 0 && x < levelStarts[i - 1]!)
  ) {
    refuse("level-starts");
  }
  const coarse = p["coarse-precisions"] ?? precisions;
  if (!uints(coarse) || coarse.length !== (precisions as number[]).length || coarse.some((x, i) => x < 1 || x > (precisions as number[])[i]!)) {
    refuse("coarse-precisions");
  }
  const localBits = p["local-bits"];
  if (!uint(localBits) || localBits < 1 || localBits > 32) refuse("local-bits");
  const vertexWidth = p["vertex-width"];
  if (!uint(vertexWidth) || vertexWidth < 2) refuse("vertex-width");
  const edgeWidth = p["edge-width"];
  if (!uint(edgeWidth) || edgeWidth < 3) refuse("edge-width");
  const cost = p["cost"];
  if (cost !== "ds" && cost !== "dm") refuse("cost");
  // One that is not a uint is as if not given (PROFILES.md).
  const costPerKm = p["cost-per-km"];
  return {
    precisions: precisions as number[],
    coarsePrecisions: coarse as number[],
    levelStarts: levelStarts as number[],
    localBits: localBits as number,
    vertexWidth: vertexWidth as number,
    edgeWidth: edgeWidth as number,
    cost: cost as CostUnit,
    costPerKm: uint(costPerKm) ? costPerKm : null,
  };
}

const RADIUS = 6_371_000;
const RAD = Math.PI / 180;

/** Metres between two points along a sphere of radius 6,371 km, the distance
 * `cost-per-km` bounds edges over (PROFILES.md). */
export function metres([lon1, lat1]: LonLat, [lon2, lat2]: LonLat): number {
  return metresBetween(lon1, lat1, lon2, lat2);
}

/** metres(), from the four numbers: for a search, without an array a point. */
export function metresBetween(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const a = Math.sin(((lat2 - lat1) * RAD) / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(((lon2 - lon1) * RAD) / 2) ** 2;
  return 2 * RADIUS * Math.asin(Math.sqrt(Math.min(1, a)));
}

/** Whether two points are within `r` metres by metres(): the distance along
 * the sphere is never less than the difference in latitude, so points
 * further apart than that by latitude alone are not, without the
 * trigonometry (a search asks for each vertex it expands). */
export function within(p: LonLat, q: LonLat, r: number): boolean {
  if (Math.abs(q[1] - p[1]) * RAD * RADIUS > r * (1 + 1e-9) + 1e-6) return false;
  return metres(p, q) <= r;
}

/** The hierarchy profile's identifier in the registry. */
export const HIERARCHY_PROFILE = "graph-ch";

/** A graph-ch file's parameters, as PROFILES.md names them. */
export interface HierarchyParams {
  /** How many of the network's levels, from 0, the hierarchy is over. */
  levels: number;
  /** The geohash length of its cells. */
  precision: number;
  /** The first unpack document; the core's is the one before. */
  unpackStart: number;
  /** Numbers a vertex takes in `p`. */
  vertexWidth: number;
  /** Numbers an edge takes in `e`. */
  edgeWidth: number;
  /** Numbers an original edge takes in `o`. */
  originalWidth: number;
  /** What the hierarchy's costs are: the network's own, or the
   * application's weights of them (`weighed`). */
  costs: "network" | "weighed";
}

/** The parameters of a file that follows graph-ch, or a RoutingError saying
 * why it cannot be searched. Parameters the profile does not name are
 * ignored. */
export function hierarchyParamsOf(index: MokujiIndex): HierarchyParams {
  if (index.profile?.id !== HIERARCHY_PROFILE) {
    throw new RoutingError(`the file follows ${index.profile ? `the profile ${index.profile.id}` : "no profile"}, not ${HIERARCHY_PROFILE}`);
  }
  const p = index.profile.params;
  const refuse = (what: string): never => {
    throw new RoutingError(`the file's ${HIERARCHY_PROFILE} parameters are not usable: ${what}`);
  };
  const at = (name: string, least: number, most = Number.MAX_SAFE_INTEGER) => {
    const value = p[name];
    if (!uint(value) || value < least || value > most) refuse(name);
    return value as number;
  };
  return {
    levels: at("levels", 1, 10),
    precision: at("precision", 1, 12),
    unpackStart: at("unpack-start", 1),
    vertexWidth: at("vertex-width", 3),
    edgeWidth: at("edge-width", 6),
    originalWidth: at("original-width", 7),
    costs: p.costs === undefined || p.costs === "network" ? "network" : p.costs === "weighed" ? "weighed" : refuse("costs"),
  };
}
