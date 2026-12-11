// Questions that take more than one lookup, answered from the primitives of
// MokujiIndex: a prefix that falls back to the longest term a query begins
// with, and the polygons holding a point, from a file of geohash coverings.

import { MokujiError } from "./errors.js";
import { checkLimit, payloadAsOf } from "./mokuji.js";
import type { CborValue, MokujiIndex, PayloadAs, PayloadOf, PayloadOptions, Postings } from "./mokuji.js";

const utf8 = new TextDecoder();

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
export async function lookupPrefix<P extends PayloadAs = "text">(
  index: MokujiIndex,
  normalized: string,
  limit = 20,
  readings: string[] = [],
  options: PayloadOptions<P> = {},
): Promise<PrefixHit<PayloadOf<P>>[]> {
  const as = payloadAsOf(options) as P;
  checkLimit(limit);
  // Nothing asked for, nothing read.
  if (limit === 0) return [];
  let entries = await index.prefix(normalized, limit);
  let within = false;
  if (!entries.length && readings.length) {
    const prefixes = [
      ...new Set(
        readings.flatMap((reading) => {
          const chars = Array.from(reading);
          return chars.slice(1, -1).map((_, i) => chars.slice(0, i + 2).join(""));
        }),
      ),
    ];
    const found = prefixes.length ? await index.exactMany(prefixes) : [];
    // Longest in characters, as the readings were cut: `.length` counts
    // UTF-16 units, and would count a character outside the BMP twice.
    const length = (s: string) => Array.from(s).length;
    let longest = -1;
    found.forEach((entry, i) => {
      if (entry && (longest < 0 || length(prefixes[i]!) > length(prefixes[longest]!))) longest = i;
    });
    if (longest >= 0) {
      entries = [found[longest]!];
      within = true;
    }
  }
  const postings = await index.postingsSpan(entries);
  const hits: Omit<PrefixHit, "payload">[] = [];
  entries.forEach((entry, i) => {
    const term = utf8.decode(entry.term);
    const match: PrefixMatch = within ? "within" : term === normalized ? "exact" : "prefix";
    for (const doc of postings[i]!.docs) hits.push({ term, doc, match });
  });
  const shown = hits.slice(0, limit);
  const payloads = await index.payloadsAs(shown.map((h) => h.doc), as);
  return shown.map((h, i) => ({ ...h, payload: payloads[i]! }));
}

// --- geohash coverings ---------------------------------------------------------
//
// A file in the shape demo/reverse builds: each polygon is a document, keyed
// by the geohash cells that cover it, coarse in its interior and fine along
// its boundary, with its label and rings as payload (`label|rings`). The
// format has no opinion about geohashes; the file says how it was built under
// the `geohash-cover` profile (SPEC.md §6, PROFILES.md), or, written before
// the profile registry, in its `attrs`, and this reads either.

const BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";

/** The geohash cell of `precision` characters holding (lat, lon). */
export function geohash(lat: number, lon: number, precision: number): string {
  let lonLo = -180;
  let lonHi = 180;
  let latLo = -90;
  let latHi = 90;
  let out = "";
  let code = 0;
  for (let i = 0; i < precision * 5; i++) {
    if (i % 2 === 0) {
      const mid = (lonLo + lonHi) / 2;
      code = code * 2 + (lon >= mid ? 1 : 0);
      if (lon >= mid) lonLo = mid;
      else lonHi = mid;
    } else {
      const mid = (latLo + latHi) / 2;
      code = code * 2 + (lat >= mid ? 1 : 0);
      if (lat >= mid) latLo = mid;
      else latHi = mid;
    }
    if (i % 5 === 4) {
      out += BASE32[code];
      code = 0;
    }
  }
  return out;
}

/**
 * The cells to look in around a point, the point's own first, for a file
 * keyed by geohash cells of one precision: a point near its cell's edge has
 * neighbours across it. The cell and the eight around it; or, `nearest`, the
 * cell and the three on the side of the point within it, which still reach
 * half a cell in every direction. Longitude wraps at the antimeridian; past a
 * pole there are no cells, and fewer come back.
 */
export function cellsAround(lat: number, lon: number, precision: number, nearest = false): string[] {
  // Coordinates are taken to be finite and the precision one a geohash has;
  // past those the four readers part, as `geohash` lets them, unchecked.
  // A cell's size: 5 bits a character, longitude taking the odd one.
  const bits = 5 * precision;
  const lonBits = Math.ceil(bits / 2);
  const h = 180 / 2 ** (bits - lonBits);
  const w = 360 / 2 ** lonBits;
  // The centre of the point's cell. A neighbour is a whole cell from it, so
  // its point lands mid-cell, never on a boundary.
  const cLat = (Math.floor((lat + 90) / h) + 0.5) * h - 90;
  const cLon = (Math.floor((lon + 180) / w) + 0.5) * w - 180;
  const rows = nearest ? [0, lat >= cLat ? 1 : -1] : [-1, 0, 1];
  const cols = nearest ? [0, lon >= cLon ? 1 : -1] : [-1, 0, 1];
  const out = [geohash(lat, lon, precision)];
  for (const dy of rows) {
    for (const dx of cols) {
      const y = cLat + dy * h;
      if (y < -90 || y > 90) continue;
      const x = ((cLon + dx * w + 540) % 360) - 180;
      const cell = geohash(y, x, precision);
      if (!out.includes(cell)) out.push(cell);
    }
  }
  return out;
}

/**
 * Where a file says how its coverings were built: the parameters of its
 * `geohash-cover` profile (PROFILES.md), or, in a file with no profile, the
 * `attrs` files carried before the registry, under their older names. A file
 * following another profile says nothing here, whatever its attrs hold.
 */
function declared(index: MokujiIndex): { profile: boolean; params: { [key: string]: CborValue } } | null {
  const profile = index.profile;
  if (profile) return profile.id === "geohash-cover" ? { profile: true, params: profile.params } : null;
  return { profile: false, params: index.attrs ?? {} };
}

/** A geohash length, 1 to 12. */
// The CBOR decoder gives integers and floats alike as numbers, so a precision
// written as the float 6.0 passes here where the other languages refuse it.
// No writer of this repository writes one.
const sanePrecision = (p: number) => Number.isInteger(p) && p >= 1 && p <= 12;

/** The geohash precisions the file is keyed at, or null when it does not
 * say: `precisions` of its `geohash-cover` profile, ascending, or the older
 * `geohash-precisions` attr (`5,6,7`). */
export function precisionsOf(index: MokujiIndex): number[] | null {
  const d = declared(index);
  if (!d) return null;
  if (d.profile) {
    const items = d.params.precisions;
    if (!Array.isArray(items) || !items.length) return null;
    if (!items.every((p): p is number => typeof p === "number" && sanePrecision(p))) return null;
    // Ascending without repeats, as the registry has it. A list that is not
    // was not written to it, and a parameter a reader cannot use counts as
    // not given (PROFILES.md), so every reader refuses the same files.
    return items.every((p, i) => i === 0 || items[i - 1]! < p) ? items : null;
  }
  const declaredText = d.params["geohash-precisions"];
  if (typeof declaredText !== "string") return null;
  const parts = declaredText.split(",").map((p) => p.trim());
  if (!parts.every((p) => /^\d+$/.test(p))) return null;
  const parsed = parts.map(Number);
  return parsed.every(sanePrecision) ? parsed : null;
}

/** Integers per degree the rings are stored in, or null when the file does
 * not say: `geometry` of its profile, or the older `geometry` attr, either as
 * `delta-int-1e5`, the exponent 0 to 12. */
export function scaleOf(index: MokujiIndex): number | null {
  const geometry = declared(index)?.params.geometry;
  const m = typeof geometry === "string" ? /^delta-int-1e(\d{1,2})$/.exec(geometry) : null;
  return m && Number(m[1]) <= 12 ? 10 ** Number(m[1]) : null;
}

/** The names of the fields a label is cut into at U+001F, or null when a
 * label is one name: `fields` of its profile, or the older `payload-fields`
 * attr (`CODE,NAME`). */
export function fieldsOf(index: MokujiIndex): string[] | null {
  const d = declared(index);
  if (!d) return null;
  if (d.profile) {
    const items = d.params.fields;
    return Array.isArray(items) && items.length && items.every((f): f is string => typeof f === "string") ? items : null;
  }
  const declaredText = d.params["payload-fields"];
  return typeof declaredText === "string" && declaredText ? declaredText.split(",").map((f) => f.trim()) : null;
}

/** A polygon as `[lon, lat]` rings, closed. */
export type Rings = [number, number][][];

/** Rings as `geometry=delta-int-1e…` writes them: `;` between rings, each the
 * first vertex then the difference from the vertex before, in integers of
 * 1/`scale` degree, without the closing vertex, which is put back. Throws
 * for values that are not integers, and for a ring of an odd number of them,
 * whose last is half a vertex (PROFILES.md, `geohash-cover`). An empty ring,
 * as a payload without rings has, is no vertices. */
export function decodeRings(text: string, scale: number): Rings {
  return text.split(";").map((part) => {
    // ASCII whitespace only, as every reader takes it.
    const values = /^[ \t\n\r]*$/.test(part) ? [] : part.split(",");
    if (values.length % 2 !== 0) throw new MokujiError("a ring holds half a vertex");
    const ring: [number, number][] = [];
    let x = 0;
    let y = 0;
    for (let i = 0; i + 1 < values.length; i += 2) {
      const dx = values[i]!.trim();
      const dy = values[i + 1]!.trim();
      if (!/^[+-]?\d+$/.test(dx) || !/^[+-]?\d+$/.test(dy)) throw new MokujiError("rings are not integers");
      x += Number(dx);
      y += Number(dy);
      ring.push([x / scale, y / scale]);
    }
    if (ring.length) ring.push(ring[0]!);
    return ring;
  });
}

/** Whether (x, y) is inside, even-odd over every ring, so a hole is one. */
export function contains(rings: Rings, x: number, y: number): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0; i < ring.length - 1; i++) {
      const [x1, y1] = ring[i]!;
      const [x2, y2] = ring[i + 1]!;
      if (y1 > y !== y2 > y && x < x1 + ((y - y1) * (x2 - x1)) / (y2 - y1)) inside = !inside;
    }
  }
  return inside;
}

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
export async function locate(
  index: MokujiIndex,
  lat: number,
  lon: number,
  options: { precisions?: number[]; scale?: number } = {},
): Promise<Located> {
  // What the caller says counts only when it says something: no precisions,
  // or a scale that is not a positive number, defers to the file.
  const given = options.precisions?.length ? options.precisions : undefined;
  if (given && !given.every((p) => Number.isInteger(p) && p >= 1 && p <= 12)) {
    throw new MokujiError("the file does not say its geohash precisions and geometry scale");
  }
  const scaleGiven = options.scale !== undefined && Number.isFinite(options.scale) && options.scale > 0 ? options.scale : undefined;
  const precisions = given ?? precisionsOf(index);
  const scale = scaleGiven ?? scaleOf(index);
  if (!precisions || !scale) {
    const other = index.profile && index.profile.id !== "geohash-cover" ? index.profile.id : null;
    throw new MokujiError(
      other
        ? `the file follows the profile ${other}, not geohash-cover`
        : "the file does not say its geohash precisions and geometry scale",
    );
  }
  const names = fieldsOf(index);
  const cell = geohash(lat, lon, Math.max(...precisions));
  const found = (await index.exactMany(precisions.map((p) => cell.slice(0, p)))).filter((e) => e !== null);
  const postings: Postings[] = await Promise.all(
    found.map((e) => (e.postingsLength === 0 ? index.implied(e) : index.postingsSpan([e]).then(([p]) => p!))),
  );
  const docs = [...new Set(postings.flatMap((p) => p.docs))].sort((a, b) => a - b);
  const payloads = await index.payloadSpan(docs);
  const polygons = docs.map((doc, i): Polygon => {
    const payload = payloads[i]!;
    // A payload with no rings is a label alone, and holds no point.
    const cut = payload.includes("|") ? payload.indexOf("|") : payload.length;
    const label = payload.slice(0, cut);
    const values = label.split("\x1f");
    const fields = names ? Object.fromEntries(names.map((name, j) => [name, values[j] ?? ""])) : null;
    return { doc, label, fields, rings: decodeRings(payload.slice(cut + 1), scale) };
  });
  return { cell, candidates: polygons.length, inside: polygons.filter((p) => contains(p.rings, lon, lat)) };
}
