// Turn-by-turn instructions for a route found: which way to turn, from the
// line's directions on either side of a vertex, and the names (and whatever
// else names a road: its route numbers, say) its steps carry. Nothing is
// read for them.
//
// An instruction is given where a step starts on another road than the one
// before (another name, or other `routes`), or where the line turns by
// `turnDegrees` or more between two steps, whatever their names: most
// streets and paths have none, and a turn from one nameless street into
// another is still a turn. The direction is the change of bearing between
// the line just before the vertex and just after it, each over up to `look`
// metres of the line, so that a short kink at a junction does not set it.

import type { LineEdge } from "./lines.js";
import { metres } from "./profile.js";
import type { LonLat } from "./profile.js";

/** What to do at a point of the route. */
export type InstructionType =
  /** Set off, along `name`. */
  | "depart"
  /** Turn onto another road (or the same one, where it turns). */
  | "turn"
  /** Bear slightly to one side, onto another road. */
  | "keep"
  /** Go straight on, onto another road. */
  | "continue"
  /** A point on the way is reached; the route goes on from it. */
  | "waypoint"
  /** The destination is reached. */
  | "arrive";

/** Which way, for "turn", "keep" and "continue". */
export type Direction = "straight" | "slight right" | "right" | "sharp right" | "uturn" | "sharp left" | "left" | "slight left";

/** An instruction; `R` is what names a road besides its name, as the steps have it. */
export interface Instruction<R = unknown> {
  type: InstructionType;
  /** Which way, for "turn", "keep" and "continue". */
  direction?: Direction;
  /** The change of bearing, in degrees, right positive (-180 to 180). */
  angle?: number;
  /** Where, as an index into the line, and the point there. */
  at: number;
  point: LonLat;
  /** The road taken from here: its name, and its `routes`. */
  name: string | null;
  routes: R[];
  /** The named junction here, if one was given at `at`. */
  junction: string | null;
  /** Metres from here to the next instruction, whole. */
  metres: number;
}

/** A piece of the route, as instructions read it: its span of the line (the
 * indices of its first and last points), its length and its road. Two steps
 * are on one road where their names are the same and their `routes` too (as
 * JSON). */
export interface InstructionStep<R = unknown> {
  line: [number, number];
  metres: number;
  name: string | null;
  routes?: readonly R[];
}

export interface InstructionOptions {
  /** Named junctions passed, by their index in the line. */
  junctions?: readonly { name: string; at: number }[];
  /** A turn smaller than this, in degrees, is no turn: the road goes on.
   * Default TURN_DEGREES. */
  turnDegrees?: number;
  /** Metres of line on either side of a vertex that set the bearings there.
   * Default 20. */
  look?: number;
}

/** A turn smaller than this is no turn: the road goes on. */
export const TURN_DEGREES = 45;
/** Below this, a change of road is "continue"; up to the turn, "keep". */
const STRAIGHT_DEGREES = 15;
const LOOK = 20;

const RAD = Math.PI / 180;

/** The initial bearing from one point to another, in degrees from north, clockwise. */
function bearing(a: LonLat, b: LonLat): number {
  const y = Math.sin((b[0] - a[0]) * RAD) * Math.cos(b[1] * RAD);
  const x = Math.cos(a[1] * RAD) * Math.sin(b[1] * RAD) - Math.sin(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.cos((b[0] - a[0]) * RAD);
  return Math.atan2(y, x) / RAD;
}

/** The point `look` metres along the line from index `i`, going by `dir` (-1 back, 1 on), within [lo, hi]. */
function along(line: readonly LonLat[], i: number, dir: -1 | 1, lo: number, hi: number, look: number): LonLat | null {
  let m = 0;
  let j = i;
  for (;;) {
    const k = j + dir;
    if (k < lo || k > hi) break;
    m += metres(line[j]!, line[k]!);
    j = k;
    if (m >= look) break;
  }
  return j === i ? null : line[j]!;
}

/** The turn at line[i], between the line before it (from `lo`) and after it
 * (to `hi`): degrees, right positive, or null where either side has no
 * length. */
export function turnAngle(line: readonly LonLat[], i: number, lo = 0, hi = line.length - 1, look = LOOK): number | null {
  const before = along(line, i, -1, lo, hi, look);
  const after = along(line, i, 1, lo, hi, look);
  if (!before || !after) return null;
  let d = bearing(line[i]!, after) - bearing(before, line[i]!);
  while (d > 180) d -= 360;
  while (d <= -180) d += 360;
  return d;
}

/** The direction of a turn of `angle` degrees (right positive), for a turn
 * of `turnDegrees` or more being no slight one. */
export function directionOf(angle: number, turnDegrees = TURN_DEGREES): Direction {
  const a = Math.abs(angle);
  const side = angle > 0 ? "right" : "left";
  if (a < STRAIGHT_DEGREES) return "straight";
  if (a < turnDegrees) return `slight ${side}`;
  if (a < 135) return side;
  if (a < 170) return `sharp ${side}`;
  return "uturn";
}

const sameRoad = (a: InstructionStep, b: InstructionStep) => a.name === b.name && JSON.stringify(a.routes ?? []) === JSON.stringify(b.routes ?? []);
const named = (s: InstructionStep) => s.name !== null || (s.routes?.length ?? 0) > 0;

/**
 * The instructions for a route of one or more legs: `legs` are each leg's
 * steps, in order, over the one `line`. The first leg with steps starts with
 * a "depart", each after it with a "waypoint" (a leg of no step, both ends
 * at one vertex, gives none); the last step ends with "arrive".
 */
export function instructions<R = unknown>(line: readonly LonLat[], legs: readonly (readonly InstructionStep<R>[])[], options: InstructionOptions = {}): Instruction<R>[] {
  const { junctions = [], turnDegrees = TURN_DEGREES, look = LOOK } = options;
  const out: Instruction<R>[] = [];
  const junctionAt = new Map<number, string>();
  for (const j of junctions) if (!junctionAt.has(j.at)) junctionAt.set(j.at, j.name);
  const give = (type: InstructionType, at: number, step: InstructionStep<R> | null, angle?: number) => {
    out.push({
      type,
      ...(angle === undefined ? {} : { direction: directionOf(angle, turnDegrees), angle: Math.round(angle) }),
      at,
      point: line[at]!,
      name: step?.name ?? null,
      routes: [...(step?.routes ?? [])],
      junction: junctionAt.get(at) ?? null,
      metres: 0,
    });
  };
  const steps = legs.flat();
  if (!steps.length || !line.length) return [];
  let first = true;
  legs.forEach((leg) => {
    if (!leg.length) return;
    give(first ? "depart" : "waypoint", leg[0]!.line[0], leg[0]!);
    first = false;
    const lo = leg[0]!.line[0], hi = leg[leg.length - 1]!.line[1];
    out[out.length - 1]!.metres += leg[0]!.metres;
    for (let i = 1; i < leg.length; i++) {
      const prev = leg[i - 1]!, step = leg[i]!;
      const at = step.line[0];
      const angle = turnAngle(line, at, lo, hi, look);
      const other = !sameRoad(prev, step) && (named(prev) || named(step));
      if (angle !== null && Math.abs(angle) >= turnDegrees) give("turn", at, step, angle);
      else if (other) {
        const a = angle ?? 0;
        give(Math.abs(a) < STRAIGHT_DEGREES ? "continue" : "keep", at, step, a);
      }
      out[out.length - 1]!.metres += step.metres;
    }
  });
  give("arrive", steps[steps.length - 1]!.line[1], null);
  for (const x of out) x.metres = Math.round(x.metres);
  return out;
}

/**
 * Steps from what RoutingLines.follow gives: one an edge, its span of the
 * line from its `at` to the next edge's (to `end` for the last: the line's
 * end by default, or where the next leg starts, for one leg's edges of a
 * route through several points), its length along it, and its road as
 * `road` says from the edge (by default its attributes' first, as a name,
 * and no routes).
 */
export function stepsOf<R = unknown>(
  line: readonly LonLat[],
  edges: readonly LineEdge[],
  road: (edge: LineEdge) => { name: string | null; routes?: readonly R[] } = (e) => ({ name: typeof e.attributes?.[0] === "string" && e.attributes[0] ? e.attributes[0] : null }),
  end = line.length - 1,
): InstructionStep<R>[] {
  return edges.map((e, i) => {
    const last = i + 1 < edges.length ? edges[i + 1]!.at : end;
    let m = 0;
    for (let j = e.at; j < last; j++) m += metres(line[j]!, line[j + 1]!);
    return { line: [e.at, last], metres: m, ...road(e) };
  });
}
