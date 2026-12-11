import type { LineEdge } from "./lines.js";
import type { LonLat } from "./profile.js";
/** What to do at a point of the route. */
export type InstructionType = 
/** Set off, along `name`. */
"depart"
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
    junctions?: readonly {
        name: string;
        at: number;
    }[];
    /** A turn smaller than this, in degrees, is no turn: the road goes on.
     * Default TURN_DEGREES. */
    turnDegrees?: number;
    /** Metres of line on either side of a vertex that set the bearings there.
     * Default 20. */
    look?: number;
}
/** A turn smaller than this is no turn: the road goes on. */
export declare const TURN_DEGREES = 45;
/** The turn at line[i], between the line before it (from `lo`) and after it
 * (to `hi`): degrees, right positive, or null where either side has no
 * length. */
export declare function turnAngle(line: readonly LonLat[], i: number, lo?: number, hi?: number, look?: number): number | null;
/** The direction of a turn of `angle` degrees (right positive), for a turn
 * of `turnDegrees` or more being no slight one. */
export declare function directionOf(angle: number, turnDegrees?: number): Direction;
/**
 * The instructions for a route of one or more legs: `legs` are each leg's
 * steps, in order, over the one `line`. The first leg with steps starts with
 * a "depart", each after it with a "waypoint" (a leg of no step, both ends
 * at one vertex, gives none); the last step ends with "arrive".
 */
export declare function instructions<R = unknown>(line: readonly LonLat[], legs: readonly (readonly InstructionStep<R>[])[], options?: InstructionOptions): Instruction<R>[];
/**
 * Steps from what RoutingLines.follow gives: one an edge, its span of the
 * line from its `at` to the next edge's (to `end` for the last: the line's
 * end by default, or where the next leg starts, for one leg's edges of a
 * route through several points), its length along it, and its road as
 * `road` says from the edge (by default its attributes' first, as a name,
 * and no routes).
 */
export declare function stepsOf<R = unknown>(line: readonly LonLat[], edges: readonly LineEdge[], road?: (edge: LineEdge) => {
    name: string | null;
    routes?: readonly R[];
}, end?: number): InstructionStep<R>[];
