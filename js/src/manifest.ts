// The manifest of a collection (MANIFEST.md): read and checked as the Rust
// reader's `Manifest::parse` checks it, restricted to a place as
// `Manifest::within` does, and written down as `Manifest::to_json` writes it,
// byte for byte, so that a manifest a page or a worker writes is the one the
// command would have.

import { MokujiError } from "./errors.js";

/** The version of MANIFEST.md this reader implements. */
export const MANIFEST_VERSION = "0.1";

/** One segment of a collection, as the manifest lists it (MANIFEST.md §2). */
export interface ManifestSegment {
  path: string;
  content_hash: string;
  length: number;
  deletes?: number[];
  region?: { countries: string[] };
  /** Files bound to this segment (MANIFEST.md §3.4), which are no part of the collection. */
  companions?: ManifestCompanion[];
}

/**
 * A file bound to a segment (MANIFEST.md §3.4): one that names the segment's
 * documents by their IDs, and so is right only beside it.
 */
export interface ManifestCompanion {
  /** Where the file is, relative to the manifest. */
  path: string;
  /** `<algorithm>:<lowercase hex>` of the whole file. */
  content_hash: string;
  /** The file's length in bytes. */
  length: number;
  /** What the companion is, in the application's terms. */
  kind: string;
}

/** A collection's manifest (MANIFEST.md §2). */
export interface Manifest {
  mokuji_manifest: string;
  generation: number;
  segments: ManifestSegment[];
}

type Json = unknown;

const isObject = (v: Json): v is Record<string, Json> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (v: Json): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function manifestError(detail: string): MokujiError {
  return new MokujiError(`manifest: ${detail}`);
}

function segmentError(path: string, detail: string): MokujiError {
  return new MokujiError(`segment ${path}: ${detail}`);
}

const isHash = (hash: string): boolean => {
  const cut = hash.indexOf(":");
  return cut > 0 && cut < hash.length - 1 && /^[0-9a-f]+$/.test(hash.slice(cut + 1));
};

/**
 * A manifest already decoded from JSON, checked: its shape, a version this
 * reader implements, at least one segment, and for each a path, a content
 * hash of the form `<algorithm>:<lowercase hex>`, deletes strictly
 * increasing, a region of distinct ISO 3166-1 alpha-2 codes, and companions
 * each with a path, a content hash, a length and a kind. Keys this
 * version does not define are left out of what is returned, as a later
 * version may add some and the rest still reads.
 */
export function checkManifest(value: Json): Manifest {
  if (!isObject(value)) throw manifestError("not a JSON object");
  const { mokuji_manifest: version, generation, segments } = value;
  if (typeof version !== "string") throw manifestError("mokuji_manifest is not a string");
  if (!isCount(generation)) throw manifestError("generation is not a non-negative integer");
  if (!Array.isArray(segments)) throw manifestError("segments is not an array");
  if (version.split(".")[0] !== MANIFEST_VERSION.split(".")[0]) {
    throw manifestError(`version ${version} is not one this reader implements`);
  }
  if (segments.length === 0) throw manifestError("a collection has no segments");
  const checked = segments.map((raw): ManifestSegment => {
    if (!isObject(raw)) throw manifestError("a segment is not an object");
    const { path, content_hash: hash, length, deletes, region, companions } = raw;
    if (typeof path !== "string") throw manifestError("a segment's path is not a string");
    if (typeof hash !== "string") throw manifestError("a segment's content_hash is not a string");
    if (!isCount(length)) throw manifestError("a segment's length is not a non-negative integer");
    if (path === "") throw manifestError("a segment has no path");
    if (!isHash(hash)) throw segmentError(path, "content_hash is not <algorithm>:<hex>");
    const segment: ManifestSegment = { path, content_hash: hash, length };
    if (deletes !== undefined) {
      if (!Array.isArray(deletes) || !deletes.every(isCount)) {
        throw manifestError("a segment's deletes are not non-negative integers");
      }
      if (deletes.some((d, i) => i > 0 && d <= deletes[i - 1]!)) {
        throw segmentError(path, "deletes are not strictly increasing");
      }
      if (deletes.length) segment.deletes = [...deletes];
    }
    if (region !== undefined && region !== null) {
      if (!isObject(region) || !Array.isArray(region.countries) || !region.countries.every((c) => typeof c === "string")) {
        throw manifestError("a segment's region is not a list of countries");
      }
      const countries = region.countries as string[];
      if (countries.length === 0) throw segmentError(path, "a region names no country");
      if (!countries.every((c) => /^[A-Z]{2}$/.test(c))) {
        throw segmentError(path, "a region's countries are ISO 3166-1 alpha-2 codes");
      }
      if (new Set(countries).size !== countries.length) throw segmentError(path, "a region names a country twice");
      segment.region = { countries: [...countries] };
    }
    if (companions !== undefined) {
      if (!Array.isArray(companions)) throw manifestError("a segment's companions are not an array");
      const checked = companions.map((c): ManifestCompanion => {
        if (!isObject(c)) throw manifestError("a companion is not an object");
        const { path: at, content_hash: hash, length: size, kind } = c;
        if (typeof at !== "string") throw manifestError("a companion's path is not a string");
        if (typeof hash !== "string") throw manifestError("a companion's content_hash is not a string");
        if (!isCount(size)) throw manifestError("a companion's length is not a non-negative integer");
        if (typeof kind !== "string") throw manifestError("a companion's kind is not a string");
        if (at === "") throw segmentError(path, "a companion has no path");
        if (!isHash(hash)) throw segmentError(path, "a companion's content_hash is not <algorithm>:<hex>");
        if (kind === "") throw segmentError(path, "a companion has no kind");
        return { path: at, content_hash: hash, length: size, kind };
      });
      if (checked.length) segment.companions = checked;
    }
    return segment;
  });
  return { mokuji_manifest: version, generation, segments: checked };
}

/** Parses and checks a manifest's JSON text (see `checkManifest`). */
export function parseManifest(text: string): Manifest {
  let value: Json;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw manifestError(error instanceof Error ? error.message : String(error));
  }
  return checkManifest(value);
}

/**
 * The collection within these countries: every segment whose region includes
 * one of them, and every segment with no region, in the same order and with
 * the same deletes. Restricting keeps collection order, so a restricted
 * collection answers as the whole one would with the other regions'
 * documents deleted (MANIFEST.md §7).
 */
export function within(manifest: Manifest, countries: string[]): Manifest {
  return {
    ...manifest,
    segments: manifest.segments.filter((s) => !s.region || s.region.countries.some((c) => countries.includes(c))),
  };
}

/** The manifest as JSON, in one key order and one layout, ending in a
 * newline: the bytes `mokuji` writes for the same collection. */
export function manifestToJson(manifest: Manifest): string {
  const ordered = {
    mokuji_manifest: manifest.mokuji_manifest,
    generation: manifest.generation,
    segments: manifest.segments.map((s) => ({
      path: s.path,
      content_hash: s.content_hash,
      length: s.length,
      // An empty list and an absent one mean the same, and only one is written.
      ...(s.deletes?.length ? { deletes: s.deletes } : {}),
      ...(s.region ? { region: { countries: s.region.countries } } : {}),
      ...(s.companions?.length
        ? {
            companions: s.companions.map((c) => ({
              path: c.path,
              content_hash: c.content_hash,
              length: c.length,
              kind: c.kind,
            })),
          }
        : {}),
    })),
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}
