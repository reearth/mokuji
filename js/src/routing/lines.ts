// The lines of a network's edges, and what they are called, in a graph-lines
// file (PROFILES.md, Candidates) bound to the network's graph-cells file: a
// route found over the network, or through a hierarchy with `places`, drawn
// along its roads or paths, its edges named. Read only for a route found,
// in one round.

import { MokujiIndex } from "../mokuji.js";
import type { OpenOptions } from "../mokuji.js";
import type { RouteEdge, RoutingGraph } from "./graph.js";
import { RoutingError } from "./profile.js";
import type { LonLat } from "./profile.js";

/** The profile's identifier (a candidate, not yet registered). */
export const LINES_PROFILE = "graph-lines";

/** An attribute of an edge, as the file has it: the application's. */
export type LineAttribute = string | number | null;

/** An edge of a route, as its line file tells it. */
export interface LineEdge {
  /** Where it starts in the route's `line`, by index. */
  at: number;
  /** Its attributes (an entry of the document's `a`), or null for none. */
  attributes: LineAttribute[] | null;
  /** Its item's numbers before the points, the attribute's place first:
   * the rest are the application's. */
  head: number[];
}

/** A route's line along its edges, and its edges. */
export interface RouteLine {
  line: LonLat[];
  edges: LineEdge[];
}

/** A document, as read: an item for each edge of its cell, and the attributes. */
interface LineDoc {
  l: (number[] | number)[];
  a: LineAttribute[][];
}

const isInt = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x);

/** A graph-lines file over a network, and the documents of it read so far. */
export class RoutingLines {
  readonly index: MokujiIndex;
  readonly graph: RoutingGraph;
  /** Numbers of an item before its points. */
  readonly head: number;
  /** The documents read so far. @internal */
  readonly docs = new Map<number, LineDoc>();
  /** Rounds of payload reads of this file so far. */
  rounds = 0;

  /** Opens a graph-lines file bound to `graph`'s network. */
  static async open(source: Parameters<typeof MokujiIndex.open>[0], graph: RoutingGraph, options: OpenOptions = {}): Promise<RoutingLines> {
    return new RoutingLines(await MokujiIndex.open(source, options), graph);
  }

  /** Lines over a file already open; a RoutingError if it is not graph-lines,
   * or not bound to `graph`'s network. */
  constructor(index: MokujiIndex, graph: RoutingGraph) {
    if (index.profile?.id !== LINES_PROFILE) {
      throw new RoutingError(`the file follows ${index.profile ? `the profile ${index.profile.id}` : "no profile"}, not ${LINES_PROFILE}`);
    }
    const head = index.profile.params["head"] ?? 1;
    if (!isInt(head) || head < 1) throw new RoutingError(`the file's ${LINES_PROFILE} parameters are not usable: head`);
    if (!graph.index.digest || !index.boundTo(graph.index)) throw new RoutingError("the line file is not bound to this network's file: build them together");
    this.index = index;
    this.graph = graph;
    this.head = head;
  }

  /** Reads the documents not yet read among `docs`, in one round. */
  private async load(docs: number[]): Promise<void> {
    const want = [...new Set(docs)].filter((d) => !this.docs.has(d));
    if (!want.length) return;
    for (const d of want) if (!(d >= 0 && d < this.index.numDocs)) throw new RoutingError(`document ${d} is not in the line file`);
    this.rounds++;
    const texts = await this.index.payloadSpan(want);
    want.forEach((d, i) => this.docs.set(d, this.parse(d, texts[i]!)));
  }

  private parse(doc: number, text: string): LineDoc {
    const refuse = (what: string): never => {
      throw new RoutingError(`line document ${doc} is not graph-lines: ${what}`);
    };
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      refuse("not JSON");
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) refuse("not an object");
    const { l, a } = value as Record<string, unknown>;
    if (!Array.isArray(l)) refuse("l");
    for (const item of l as unknown[]) {
      if (isInt(item)) {
        if (item < 0) refuse("l");
      } else if (!Array.isArray(item) || item.length < this.head || (item.length - this.head) % 2 || !item.every(isInt) || item[0]! < -1) refuse("l");
    }
    const attrs = a ?? [];
    if (!Array.isArray(attrs) || !attrs.every((x) => Array.isArray(x) && x.every((y) => y === null || typeof y === "string" || typeof y === "number"))) refuse("a");
    return { l: l as (number[] | number)[], a: attrs as LineAttribute[][] };
  }

  /**
   * The line along a route's edges, and each edge's attributes: the
   * documents of the cells its edges start in and end in, read in one round,
   * and, for an item of 0, the network's cell of its edge's end where it is
   * not read. Every edge needs its place (`index`): one unpacked from a
   * hierarchy without `places` has none, and is refused.
   */
  async follow(edges: readonly RouteEdge[]): Promise<RouteLine> {
    const graph = this.graph;
    const unit = graph.unit;
    const ew = graph.params.edgeWidth;
    for (const e of edges) {
      if (!(e.index >= 0)) throw new RoutingError("an edge unpacked from a hierarchy without places has no place to find its line by");
    }
    const docOf = (key: number) => Math.floor(key / unit);
    await this.load(edges.flatMap((e) => [docOf(e.from), docOf(e.to)]));
    // An item of 0 is found among the edges of its end's cell in the network.
    const zero = edges.filter((e) => this.docs.get(docOf(e.from))!.l[e.index / ew] === 0);
    if (zero.length) await graph.load(zero.map((e) => docOf(e.to)));

    const line: LonLat[] = [];
    const out: LineEdge[] = [];
    const millionths = (p: LonLat) => [Math.round(p[0] * 1e6), Math.round(p[1] * 1e6)] as const;
    for (const e of edges) {
      const doc = this.docs.get(docOf(e.from))!;
      let item = doc.l[e.index / ew];
      if (item === undefined) throw new RoutingError(`line document ${docOf(e.from)} has no item for the edge at ${e.index}`);
      let from = doc;
      let reversed = false;
      if (!Array.isArray(item)) {
        // The same edge the other way, at its end.
        from = this.docs.get(docOf(e.to))!;
        if (item > 0) item = from.l[item - 1];
        else {
          const cell = graph.cells.get(docOf(e.to))!;
          let found: number[] | undefined;
          for (let x = cell.out.start(e.to % unit), xe = cell.out.end(e.to % unit); x < xe; x++) {
            const j = cell.out.at(x);
            const it = from.l[j / ew];
            if (cell.e[j + 1] === e.from && Array.isArray(it)) {
              found = it;
              break;
            }
          }
          item = found;
        }
        if (!Array.isArray(item)) throw new RoutingError(`no line for the edge from ${e.from} to ${e.to}`);
        reversed = true;
      }
      const start = reversed ? e.points[1] : e.points[0];
      let [x, y] = millionths(start);
      const between: LonLat[] = [];
      for (let k = this.head; k < item.length; k += 2) {
        x += item[k]!;
        y += item[k + 1]!;
        between.push([x / 1e6, y / 1e6]);
      }
      if (reversed) between.reverse();
      if (!line.length) line.push(e.points[0]);
      const at = line.length - 1;
      for (const p of between) line.push(p);
      line.push(e.points[1]);
      const head = item.slice(0, this.head);
      const attr = head[0]!;
      out.push({ at, attributes: attr >= 0 ? (from.a[attr] ?? null) : null, head });
    }
    return { line, edges: out };
  }
}
