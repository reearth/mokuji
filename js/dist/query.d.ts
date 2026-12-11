import type { MokujiIndex, PayloadAs, PayloadOf, PayloadOptions } from "./mokuji.js";
/** How a hit of `lookupPrefix` relates to what was asked. */
export type PrefixMatch = "exact" | "prefix" | "within";
export interface PrefixHit<T = string> {
    term: string;
    doc: number;
    payload: T;
    /** `exact` for the term asked for, `prefix` for one that begins with it,
     * `within` for the longest term a reading begins with: what was asked lies
     * within it. */
    match: PrefixMatch;
}
/**
 * The terms that begin with `normalized`, as many as `limit` documents, or,
 * when none does, the longest term that one of `readings` begins with.
 *
 * The fallback is for keys that a query runs past: an address typed with
 * its block and lot after the town, when the file keys towns, finds the
 * town. Every prefix of every reading, from two characters to one fewer than
 * the reading, is looked up at once; prefixes of one string fall in one or
 * two dictionary blocks, read together. `normalized` and `readings` are
 * already normalized, as the file's tokenizer does (`index.normalize`). The
 * payload is text unless `payloadAs` asks for bytes.
 *
 * `limit` counts documents, unlike `index.lookup`'s, which counts terms. A
 * limit of zero is asked for nothing, and reads nothing, the fallback
 * included; a negative one is refused with a RangeError.
 */
export declare function lookupPrefix<P extends PayloadAs = "text">(index: MokujiIndex, normalized: string, limit?: number, readings?: string[], options?: PayloadOptions<P>): Promise<PrefixHit<PayloadOf<P>>[]>;
/** The geohash cell of `precision` characters holding (lat, lon). */
export declare function geohash(lat: number, lon: number, precision: number): string;
/**
 * The cells to look in around a point, the point's own first, for a file
 * keyed by geohash cells of one precision: a point near its cell's edge has
 * neighbours across it. The cell and the eight around it; or, `nearest`, the
 * cell and the three on the side of the point within it, which still reach
 * half a cell in every direction. Longitude wraps at the antimeridian; past a
 * pole there are no cells, and fewer come back.
 */
export declare function cellsAround(lat: number, lon: number, precision: number, nearest?: boolean): string[];
/** The geohash precisions the file is keyed at, or null when it does not
 * say: `precisions` of its `geohash-cover` profile, ascending, or the older
 * `geohash-precisions` attr (`5,6,7`). */
export declare function precisionsOf(index: MokujiIndex): number[] | null;
/** Integers per degree the rings are stored in, or null when the file does
 * not say: `geometry` of its profile, or the older `geometry` attr, either as
 * `delta-int-1e5`, the exponent 0 to 12. */
export declare function scaleOf(index: MokujiIndex): number | null;
/** The names of the fields a label is cut into at U+001F, or null when a
 * label is one name: `fields` of its profile, or the older `payload-fields`
 * attr (`CODE,NAME`). */
export declare function fieldsOf(index: MokujiIndex): string[] | null;
/** A polygon as `[lon, lat]` rings, closed. */
export type Rings = [number, number][][];
/** Rings as `geometry=delta-int-1e…` writes them: `;` between rings, each the
 * first vertex then the difference from the vertex before, in integers of
 * 1/`scale` degree, without the closing vertex, which is put back. Throws
 * for values that are not integers, and for a ring of an odd number of them,
 * whose last is half a vertex (PROFILES.md, `geohash-cover`). An empty ring,
 * as a payload without rings has, is no vertices. */
export declare function decodeRings(text: string, scale: number): Rings;
/** Whether (x, y) is inside, even-odd over every ring, so a hole is one. */
export declare function contains(rings: Rings, x: number, y: number): boolean;
export interface Polygon {
    doc: number;
    /** The payload before its rings. */
    label: string;
    /** The label cut at U+001F and named by the file's fields (`fieldsOf`), or
     * null when the file names no fields. */
    fields: Record<string, string> | null;
    rings: Rings;
}
export interface Located {
    /** The point's cell, at the finest precision the file is keyed at. */
    cell: string;
    /** How many polygons the cells named, before the point was tested. */
    candidates: number;
    /** The ones holding the point. */
    inside: Polygon[];
}
/**
 * The polygons holding (lat, lon), from a file of geohash coverings.
 *
 * Every precision is looked up, not only the finest that matches, since a
 * point can be in one polygon's coarse interior cell and another's fine
 * boundary cell at once. The cells are prefixes of one string, so they fall
 * in neighbouring dictionary blocks, read together; the candidates' rings
 * come with their payload, and an even-odd test settles them. Throws for a
 * file that does not say its precisions and geometry, unless they are given.
 */
export declare function locate(index: MokujiIndex, lat: number, lon: number, options?: {
    precisions?: number[];
    scale?: number;
}): Promise<Located>;
