// Splitting text into words over a morph-dict file and the morph-matrix file
// it is bound to (PROFILES.md, Candidates), as MeCab splits with the same
// dictionary: a lattice of dictionary and unknown-word nodes, and the path
// through it whose costs add up to the least.
//
// A split reads in three rounds, each made at once: the term blocks of every
// substring the text could hold as a word, the surfaces found, and the matrix
// tiles holding the connections the lattice costs; a round more for a file
// whose payload offsets are in chunks. Tiles read stay read, for the next
// split, and so do the substrings looked up, up to a bound.

import { MokujiIndex } from "../mokuji.js";
import type { OpenOptions } from "../mokuji.js";
import { MAX_CATEGORIES, MorphError, matrixParamsOf, paramsOf } from "./profile.js";
import type { DictionaryParams, MatrixParams } from "./profile.js";

/** A word of a split. */
export interface Morpheme {
  /** The word as the text has it. */
  surface: string;
  /** Where it starts and ends in the text, in code points. */
  start: number;
  end: number;
  /** Its part of speech, as the dictionary writes it. */
  pos: string;
  left: number;
  right: number;
  /** Its word cost. */
  cost: number;
  /** Whether it is an unknown word, made from its characters' category. */
  unknown: boolean;
  /** The application's values after the profile's four: for IPADIC as
   * demo/morph builds it, a base form and a reading. */
  extra: (string | number)[];
}

/** One entry of a surface document or of the header's `unknown`. */
type Entry = { left: number; right: number; cost: number; pos: number; extra: (string | number)[] };

interface Category {
  name: string;
  invoke: boolean;
  group: boolean;
  length: number;
}

/** A node of the lattice: a word from `wordStart` to `end`, reached at
 * `start`, which is before any characters passed over. */
interface Node {
  start: number;
  wordStart: number;
  end: number;
  entry: Entry;
  unknown: boolean;
  /** The least cost of a path from the start to here, this word included. */
  total: number;
  prev: Node | null;
}

/** How many substrings, words or not, a dictionary keeps between splits. */
const SURFACES_KEPT = 200_000;

const uint = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isCost = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= -(2 ** 31) && (v as number) < 2 ** 31;

export class MorphDictionary {
  readonly index: MokujiIndex;
  readonly matrix: MokujiIndex;
  readonly params: DictionaryParams;
  readonly matrixParams: MatrixParams;
  private pos: string[] = [];
  private categories: Category[] = [];
  private ranges: [number, number, bigint][] = [];
  private unknown: Entry[][] = [];
  private space = 0n;
  /** A code point's categories, as a bit for each, and its own. */
  private infoCache = new Map<number, { mask: bigint; own: number }>();
  /** Surfaces looked up: their entries, or null for a substring that is no word. */
  private surfaces = new Map<string, Entry[] | null>();
  /** How many substrings `surfaces` holds before it starts again: a field,
   * not the constant itself, so that a test can make it small. */
  private surfacesKept = SURFACES_KEPT;
  /** Tiles of the matrix read, by document. */
  private tiles = new Map<number, number[]>();

  /** The dictionary in `dictionary`, a morph-dict file, with the connection
   * costs in `matrix`, the morph-matrix file it is bound to. Reads the header. */
  static async open(
    dictionary: Parameters<typeof MokujiIndex.open>[0],
    matrix: Parameters<typeof MokujiIndex.open>[0],
    options: OpenOptions = {},
  ): Promise<MorphDictionary> {
    const [d, m] = await Promise.all([MokujiIndex.open(dictionary, options), MokujiIndex.open(matrix, options)]);
    const dict = new MorphDictionary(d, m);
    await dict.readHeader();
    return dict;
  }

  /** A dictionary over files already open; a MorphError if either does not
   * follow its profile, or the dictionary is not bound to the matrix, whose
   * context IDs it would then be naming wrongly. Its header is read by
   * `open`, or on the first split. */
  constructor(index: MokujiIndex, matrix: MokujiIndex) {
    this.params = paramsOf(index);
    this.matrixParams = matrixParamsOf(matrix);
    if (!index.boundTo(matrix)) throw new MorphError("the dictionary is not bound to this matrix file");
    this.index = index;
    this.matrix = matrix;
  }

  private headerRead = false;

  private async readHeader(): Promise<void> {
    if (this.headerRead) return;
    const [text] = await this.index.payloadSpan([this.params.surfaces]);
    const refuse = (what: string): never => {
      throw new MorphError(`the dictionary's header is not in the profile's form: ${what}`);
    };
    let h: Record<string, unknown>;
    try {
      h = JSON.parse(text!);
    } catch {
      return refuse("not JSON");
    }
    if (h === null || typeof h !== "object" || Array.isArray(h)) refuse("not an object");
    const { pos, categories, ranges, unknown } = h as Record<string, unknown>;
    if (!Array.isArray(pos) || !pos.every((p) => typeof p === "string")) refuse("pos");
    this.pos = pos as string[];
    if (!Array.isArray(categories) || categories.length === 0 || categories.length > MAX_CATEGORIES) refuse("categories");
    this.categories = (categories as unknown[]).map((c) => {
      if (!Array.isArray(c) || typeof c[0] !== "string" || typeof c[1] !== "boolean" || typeof c[2] !== "boolean" || !uint(c[3])) {
        return refuse("a category");
      }
      return { name: c[0], invoke: c[1], group: c[2], length: c[3] };
    });
    const n = this.categories.length;
    if (new Set(this.categories.map((c) => c.name)).size !== n) refuse("two categories have one name");
    if (!Array.isArray(ranges)) refuse("ranges");
    this.ranges = (ranges as unknown[]).map((r) => {
      if (!Array.isArray(r) || !uint(r[0]) || !uint(r[1]) || r[0] > r[1] || r[1] > 0xfffe) return refuse("a range");
      const cats = r[2];
      if (!Array.isArray(cats) || cats.length === 0 || !cats.every((c) => uint(c) && c < n) || new Set(cats).size !== cats.length) {
        return refuse("a range's categories");
      }
      // The own category first, then the rest; the mask holds them all.
      const own = BigInt(cats[0] as number);
      const mask = (cats as number[]).reduce((m, c) => m | (1n << BigInt(c)), 0n);
      return [r[0], r[1], (mask << 16n) | own] as [number, number, bigint];
    });
    if (!Array.isArray(unknown) || unknown.length !== n) refuse("unknown");
    this.unknown = (unknown as unknown[]).map((list) => {
      if (!Array.isArray(list) || list.length === 0) return refuse("a category's unknown-word entries");
      return list.map((e) => this.entry(e));
    });
    this.space = this.info(0x20).mask;
    this.headerRead = true;
  }

  /** An entry as the profile writes it, checked against the matrix. */
  private entry(e: unknown): Entry {
    const { leftSize, rightSize } = this.matrixParams;
    if (
      !Array.isArray(e) ||
      !(uint(e[0]) && e[0] < leftSize) ||
      !(uint(e[1]) && e[1] < rightSize) ||
      !isCost(e[2]) ||
      !(uint(e[3]) && e[3] < this.pos.length)
    ) {
      throw new MorphError("an entry is not in the profile's form, or names what does not exist");
    }
    return { left: e[0], right: e[1], cost: e[2], pos: e[3], extra: e.slice(4) };
  }

  /** A code point's categories: the last range holding it gives them. Past
   * U+FFFE, U+0000's: MeCab's table stops at U+FFFE, and it reads a
   * character past U+FFFF as U+0000. */
  private info(cp: number): { mask: bigint; own: number } {
    if (cp > 0xfffe) cp = 0;
    let info = this.infoCache.get(cp);
    if (info) return info;
    info = { mask: 1n, own: 0 };
    for (let i = this.ranges.length - 1; i >= 0; i--) {
      const [first, last, packed] = this.ranges[i]!;
      if (first <= cp && cp <= last) {
        info = { mask: packed >> 16n, own: Number(packed & 0xffffn) };
        break;
      }
    }
    this.infoCache.set(cp, info);
    return info;
  }

  /** The entries of each of `substrings`, null for one that is no word:
   * those not yet looked up read in one round of lookups and one of
   * payloads. The split keeps what this returns, not the shared cache, which
   * another split may clear while this one waits on a read. */
  private async lookUp(substrings: string[]): Promise<Map<string, Entry[] | null>> {
    // Almost every substring is no word, so the cache is mostly nulls; past
    // a bound it starts again rather than grow with every text split.
    if (this.surfaces.size > this.surfacesKept) this.surfaces.clear();
    const known = new Map<string, Entry[] | null>();
    const want: string[] = [];
    for (const s of new Set(substrings)) {
      const cached = this.surfaces.get(s);
      if (cached !== undefined) known.set(s, cached);
      else want.push(s);
    }
    if (!want.length) return known;
    const found = await this.index.exactMany(want);
    const docs: number[] = [];
    const names: string[] = [];
    const keep = (s: string, entries: Entry[] | null) => {
      known.set(s, entries);
      this.surfaces.set(s, entries);
    };
    want.forEach((s, i) => {
      const e = found[i];
      if (!e) keep(s, null);
      else if (e.termId >= this.params.surfaces) throw new MorphError("a surface names a document past the surfaces");
      else {
        docs.push(e.termId);
        names.push(s);
      }
    });
    if (!docs.length) return known;
    const order = docs.map((d, i) => [d, i] as const).sort((a, b) => a[0] - b[0]);
    const payloads = await this.index.payloadSpan(order.map(([d]) => d));
    order.forEach(([, i], k) => {
      let list: unknown;
      try {
        list = JSON.parse(payloads[k]!);
      } catch {
        throw new MorphError("a surface document is not JSON");
      }
      if (!Array.isArray(list) || list.length === 0) throw new MorphError("a surface document holds no entry");
      keep(names[i]!, list.map((e) => this.entry(e)));
    });
    return known;
  }

  /** Reads, in one round, what the costs of `pairs` need: the left IDs each
   * right ID is followed by: the tiles of the matrix they are in. */
  private async loadCosts(pairs: Map<number, Set<number>>): Promise<void> {
    const { columns, tilesPerRow } = this.matrixParams;
    const wanted = new Set<number>();
    for (const [r, lefts] of pairs) for (const l of lefts) wanted.add(r * tilesPerRow + Math.floor(l / columns));
    const want = [...wanted].filter((t) => !this.tiles.has(t)).sort((a, b) => a - b);
    if (!want.length) return;
    const payloads = await this.matrix.payloadSpan(want);
    want.forEach((t, i) => {
      let tile: unknown;
      try {
        tile = JSON.parse(payloads[i]!);
      } catch {
        throw new MorphError("a matrix tile is not JSON");
      }
      const first = (t % tilesPerRow) * columns;
      const length = Math.min(columns, this.matrixParams.leftSize - first);
      if (!Array.isArray(tile) || tile.length !== length || !tile.every(isCost)) {
        throw new MorphError("a matrix tile is not its columns' costs");
      }
      this.tiles.set(t, tile as number[]);
    });
  }

  /** The cost of a word of right ID `right` followed by one of left ID
   * `left`, once `loadCosts` has read it. */
  private cost(right: number, left: number): number {
    const { columns, tilesPerRow } = this.matrixParams;
    return this.tiles.get(right * tilesPerRow + Math.floor(left / columns))![left % columns]!;
  }

  /** The connections a split of `text` costs: for each right ID, the left IDs
   * that follow it somewhere in the lattice. Reads the words, as a split
   * does, but no cost; a writer counts these over a corpus to number the
   * left IDs most used first (`leftOrder`). */
  async connections(text: string): Promise<Map<number, Set<number>>> {
    return (await this.lattice(text)).pairs;
  }

  /** The words of `text`, in order: the lowest-cost split. */
  async split(text: string): Promise<Morpheme[]> {
    const { n, chars, bos, starting, last, pairs } = await this.lattice(text);
    if (n === 0) return [];
    await this.loadCosts(pairs);
    return this.search(n, chars, bos, starting, last);
  }

  /** The lattice of `text`, its words read: the nodes starting at each
   * position, the last position a node ends, and the connections between
   * them. */
  private async lattice(text: string) {
    await this.readHeader();
    const chars = [...text];
    const n = chars.length;
    const pairs = new Map<number, Set<number>>();
    const bos: Node = { start: 0, wordStart: 0, end: 0, entry: { left: 0, right: 0, cost: 0, pos: -1, extra: [] }, unknown: false, total: 0, prev: null };
    const starting: Node[][] = Array.from({ length: n + 1 }, () => []);
    if (n === 0) return { n, chars, bos, starting, last: 0, pairs };
    const { maxLength, maxGroup } = this.params;
    const masks = chars.map((c) => this.info(c.codePointAt(0)!));
    const alike = (a: bigint, b: bigint) => (a & b) !== 0n;

    // Every substring a word could be, from every position: more than the
    // lattice will start words at, but known before it is built, so that
    // they are read in one round.
    const subs: string[] = [];
    for (let i = 0; i < n; i++) {
      let s = "";
      for (let k = i; k < Math.min(n, i + maxLength); k++) subs.push((s += chars[k]));
    }
    const entriesOf = await this.lookUp(subs);

    // The nodes starting at `start`, in the order MeCab makes them.
    const nodesAt = (start: number): Node[] => {
      let p = start;
      let c = this.space;
      while (p < n && alike(c, masks[p]!.mask)) c = masks[p++]!.mask;
      if (p === n) return [];
      const made: Node[] = [];
      const add = (end: number, entries: Entry[], unknown: boolean) => {
        for (const entry of entries) made.push({ start, wordStart: p, end, entry, unknown, total: 0, prev: null });
      };
      let s = "";
      for (let k = p; k < Math.min(n, p + maxLength); k++) {
        const entries = entriesOf.get((s += chars[k]));
        if (entries) add(k + 1, entries, false);
      }
      const x = masks[p]!;
      const category = this.categories[x.own]!;
      if (made.length && !category.invoke) return made;
      const unk = this.unknown[x.own]!;
      let groupEnd = -1;
      if (category.group) {
        let q = p + 1;
        let m = x.mask;
        while (q < n && alike(m, masks[q]!.mask)) m = masks[q++]!.mask;
        if (q - p - 1 <= maxGroup) add(q, unk, true);
        groupEnd = q;
      }
      let end = p + 1;
      for (let i = 1; i <= category.length; i++) {
        if (end === groupEnd) break;
        add(end, unk, true);
        if (end >= n || !alike(x.mask, masks[end]!.mask)) break;
        end++;
      }
      if (!made.length) add(p + 1, unk, true);
      return made;
    };

    // The lattice, from the start, at every position a word ends.
    const ending: Node[][] = Array.from({ length: n + 1 }, () => []);
    ending[0]!.push(bos);
    for (let pos = 0; pos < n; pos++) {
      if (!ending[pos]!.length) continue;
      const made = nodesAt(pos);
      starting[pos] = made;
      for (const node of made) ending[node.end]!.push(node);
    }
    // The connections the search will cost: at each position, every word
    // ending there to every word starting there, and at the end, to the end.
    let last = n;
    while (last > 0 && !ending[last]!.length) last--;
    const pair = (right: number, left: number) => {
      let lefts = pairs.get(right);
      if (!lefts) pairs.set(right, (lefts = new Set()));
      lefts.add(left);
    };
    for (let pos = 0; pos <= last; pos++) {
      const lefts = pos === last ? [0] : starting[pos]!.map((node) => node.entry.left);
      for (const l of ending[pos]!) for (const left of lefts) pair(l.entry.right, left);
    }
    return { n, chars, bos, starting, last, pairs };
  }

  /** The lowest-cost path through a lattice whose costs are read. */
  private search(n: number, chars: string[], bos: Node, starting: Node[][], last: number): Morpheme[] {
    // MeCab connects a position's nodes in the reverse of the order it made
    // them, and of the nodes ending where one starts takes the first of
    // least cost, the one connected last; so the lists ending at a position
    // are kept in the order connected, and ties go to the later.
    const connected: Node[][] = Array.from({ length: n + 1 }, () => []);
    connected[0]!.push(bos);
    const best = (at: number, left: number, cost: number, node: Node) => {
      let prev: Node | null = null;
      let total = Infinity;
      for (const l of connected[at]!) {
        const t = l.total + this.cost(l.entry.right, left) + cost;
        if (t <= total) {
          total = t;
          prev = l;
        }
      }
      node.prev = prev;
      node.total = total;
    };
    for (let pos = 0; pos < n; pos++) {
      if (!connected[pos]!.length) continue;
      const made = starting[pos]!;
      for (let i = made.length - 1; i >= 0; i--) {
        const node = made[i]!;
        best(pos, node.entry.left, node.entry.cost, node);
        connected[node.end]!.push(node);
      }
    }
    const eos: Node = { start: last, wordStart: last, end: last, entry: { left: 0, right: 0, cost: 0, pos: -1, extra: [] }, unknown: false, total: 0, prev: null };
    best(last, 0, 0, eos);

    const words: Morpheme[] = [];
    for (let node = eos.prev; node && node !== bos; node = node.prev) {
      const { entry } = node;
      words.push({
        surface: chars.slice(node.wordStart, node.end).join(""),
        start: node.wordStart,
        end: node.end,
        pos: this.pos[entry.pos]!,
        left: entry.left,
        right: entry.right,
        cost: entry.cost,
        unknown: node.unknown,
        extra: entry.extra,
      });
    }
    return words.reverse();
  }
}
