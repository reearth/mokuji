// What a graph-cells file says of the moves at its vertices (PROFILES.md,
// "Links and transitions"): the links its edges are of, what a transition
// from one link onto another adds (`t`), the sequences of them that count
// only made in turn (`q`), and where a route may turn back (`turn-back`).
// The search keeps to them as Rules of its own, before the application's,
// over the network and through a hierarchy alike: a hierarchy over such a
// network has its edges' ends (`ends`) and its core vertices' `t` and `q`.

import type { Rules, Step, Vertex } from "./graph.js";
import { RoutingError } from "./profile.js";
import type { GraphParams, HierarchyParams, TurnBack } from "./profile.js";

/** How a search keeps to a file's transitions and `turn-back`. */
export interface TransitionOptions {
  /** Whether to keep to the transitions; true unless given. Through a
   * hierarchy built over them they are always kept to, and false is refused. */
  links?: boolean;
  /** Whether to keep to `turn-back`; true unless given, and as `links`
   * through a hierarchy. */
  turnBack?: boolean;
  /** What a transition or a sequence adds, as the application weighs it:
   * asked for each move a `t` entry names and each sequence made, with what
   * the file says (0 or more) and the vertex it is at, it gives a cost no
   * less than 0, or null for a move not to be made. What the file says
   * unless given. A move no entry names adds nothing and is not asked
   * about, nor is one the file bars (−1). */
  cost?: (added: number, at: Vertex) => number | null;
}

/** A route's state: the link it arrived by, the keys of the vertex it
 * arrived from, and the sequences it is along, as [sequence, next step]. */
interface State {
  link: number;
  back: number[];
  along: number[][];
  /** Its id, once asked: a state is never changed after it is made. */
  id?: string;
}

/** What a cell's payload says of its vertices' moves, by their place. */
interface Moves {
  /** A place → "from,to" → what the move adds, or −1. */
  t: Map<number, Map<string, number>>;
  /** A place → the steps there, [sequence, step, from, to, then] each. */
  q: Map<number, number[][]>;
}

const NONE: Moves = { t: new Map(), q: new Map() };
const read = new WeakMap<object, Moves>();

const isInts = (value: unknown): value is number[] => Array.isArray(value) && value.every((x) => Number.isSafeInteger(x));

/** The moves a cell's payload says, read once a payload. */
function movesOf(payload: Readonly<Record<string, unknown>>): Moves {
  let moves = read.get(payload);
  if (moves) return moves;
  const { t, q } = payload;
  if (t === undefined && q === undefined) {
    read.set(payload, NONE);
    return NONE;
  }
  const ts = t ?? [];
  const qs = q ?? [];
  if (!isInts(ts) || ts.length % 4 || ts.some((x, i) => i % 4 === 3 && x < -1)) throw new RoutingError("a cell's t is not transitions of four numbers each");
  if (!isInts(qs) || qs.length % 6 || qs.some((x, i) => (i % 6 === 2 && x < 0) || (i % 6 === 5 && x < -2))) {
    throw new RoutingError("a cell's q is not steps of six numbers each");
  }
  moves = { t: new Map(), q: new Map() };
  for (let j = 0; j < ts.length; j += 4) {
    const at = moves.t.get(ts[j]!) ?? moves.t.set(ts[j]!, new Map()).get(ts[j]!)!;
    at.set(`${ts[j + 1]},${ts[j + 2]}`, ts[j + 3]!);
  }
  for (let j = 0; j < qs.length; j += 6) {
    (moves.q.get(qs[j]!) ?? moves.q.set(qs[j]!, []).get(qs[j]!)!).push(qs.slice(j + 1, j + 6));
  }
  read.set(payload, moves);
  return moves;
}

/**
 * The sequences a route is along after arriving by `link` and leaving by
 * `out` at a vertex with these steps, and what those it makes add; null if
 * one of them bars the move (PROFILES.md: a route along step k that makes
 * it goes on to k + 1, or has made the sequence; at a vertex where the
 * sequence has no step k, it stays along it while it keeps to its link).
 */
export function onward(along: number[][], steps: number[][] | undefined, link: number, out: number): { along: number[][]; added: number[] } | null {
  const next: number[][] = [];
  const added: number[] = [];
  const made = (then: number, sequence: number, step: number) => {
    if (then === -1) return false;
    if (then === -2) next.push([sequence, step + 1]);
    else added.push(then);
    return true;
  };
  for (const [sequence, k] of along) {
    const step = steps?.find((x) => x[0] === sequence && x[1] === k && x[2] === link && x[3] === out);
    if (step) {
      if (!made(step[4]!, sequence!, k!)) return null;
    } else if (out === link && link !== 0 && !steps?.some((x) => x[0] === sequence && x[1] === k)) next.push([sequence!, k!]);
  }
  for (const x of steps ?? []) {
    if (x[1] !== 0 || x[2] !== link || x[3] !== out) continue;
    if (!made(x[4]!, x[0]!, 0)) return null;
  }
  // Along a step once, however reached: a route that both stays along it and
  // starts it again (round a link that is a loop) is in one state, not a new
  // one each lap.
  next.sort((p, q) => p[0]! - q[0]! || p[1]! - q[1]!);
  return { along: next.filter((x, i) => i === 0 || x[0] !== next[i - 1]![0] || x[1] !== next[i - 1]![1]), added };
}

/** What the transitions rules need of the files searched. */
export interface TransitionFiles {
  network: GraphParams;
  /** The hierarchy searched through, if any. */
  hierarchy?: HierarchyParams;
  /** A vertex's keys at every level by one of them, where its cell is read. */
  keysOf: (key: number) => number[] | null;
}

/** The rules that keep to a file's transitions and `turn-back`, or null when
 * it has neither or the options leave both out. */
export function transitionRules(files: TransitionFiles, options: TransitionOptions = {}): Rules<State> | null {
  const { network, hierarchy } = files;
  // Through a hierarchy built over them, the file's rules are kept to: its
  // shortcuts leave out the moves they bar (a turn back where it may not),
  // so a search that left the rules out would miss routes over the network.
  if (hierarchy && hierarchy.ends && ((options.links === false && network.edgeLink !== null) || (options.turnBack === false && network.turnBack !== null))) {
    throw new RangeError("a search through a hierarchy keeps to the network's transitions and turn-back: leave them out only over the network");
  }
  const edgeLink = options.links === false ? null : network.edgeLink;
  const turnBack: TurnBack | null = options.turnBack === false ? null : network.turnBack;
  if (edgeLink === null && turnBack === null) return null;
  if (hierarchy && !hierarchy.ends) throw new RoutingError("the network has transitions or turn-back, and the hierarchy has not its edges' ends (ends) to keep to them");
  const hTurnBack = turnBack && hierarchy ? hierarchy.turnBack : null;
  if (turnBack && hierarchy && !hTurnBack) throw new RoutingError("the network has turn-back, and the hierarchy has not");
  const weigh = options.cost;
  const add = (cost: number, added: number, at: Vertex) => {
    if (!weigh) return cost + added;
    const w = weigh(added, at);
    if (w === null) return null;
    if (!(w >= 0)) throw new RangeError(`a transition weighed ${w}, less than 0`);
    return cost + w;
  };
  return {
    start: () => ({ link: 0, back: [], along: [], id: undefined }),
    id: (s) => (s.id ??= `${edgeLink === null ? "" : s.link}:${turnBack === null ? "" : (s.back[0] ?? -1)}:${s.along.length ? s.along.map((x) => x.join(".")).join(",") : ""}`),
    step(state: State, step: Step) {
      // A change of level is not a move: the route still arrives by its link.
      if (step.kind === "level") return { state };
      const from = step.from;
      // A hierarchy's edge says how it starts and ends, in its numbers after
      // the six (PROFILES.md, graph-ch); a network's edge is its own link.
      const shortcut = step.kind !== "edge";
      const out = shortcut ? step.number(6) : edgeLink === null ? 0 : step.number(edgeLink);
      let cost: number | null = step.cost;
      if (turnBack) {
        const ahead = shortcut ? step.number(8) : step.to;
        const tb = from.source === "hierarchy" ? hTurnBack! : turnBack;
        if (state.back.includes(ahead) && !(from.number(tb.place) & tb.mask)) return null;
      }
      let along = state.along;
      if (edgeLink !== null) {
        const moves = movesOf(from.payload);
        const t = moves.t.get(from.place)?.get(`${state.link},${out}`);
        if (t === -1) return null;
        // An entry of 0 too is weighed: the application may make it cost.
        if (t !== undefined) cost = add(cost, t, from);
        if (cost === null) return null;
        const steps = moves.q.get(from.place);
        if (steps || along.length) {
          const next = onward(along, steps, state.link, out);
          if (!next) return null;
          along = next.along;
          for (const a of next.added) {
            if ((cost = add(cost!, a, from)) === null) return null;
          }
        }
      }
      // After a hierarchy's edge, the vertex before its end is known by its
      // name, and by its other keys only where its network cell is read. A
      // route that then leaves the upper levels at the end and goes back to
      // that vertex by a lower level's edge is not seen to turn back there:
      // it needs the vertex at two levels and such an edge, and reading the
      // cell for every edge would cost a round each.
      const back = turnBack === null ? [] : shortcut ? (files.keysOf(step.number(9)) ?? [step.number(9)]) : from.keys;
      const link = edgeLink === null ? 0 : shortcut ? step.number(7) : out;
      return { state: { link, back, along, id: undefined }, cost: cost! };
    },
  };
}

/** The rules a search keeps to: the file's transitions and `turn-back` as
 * `transitions` says, then the application's; undefined for none. */
export function searchRules(files: TransitionFiles, transitions: boolean | TransitionOptions | undefined, rules: Rules<any> | undefined): Rules<any> | undefined {
  const own = transitionRules(files, transitions === false ? { links: false, turnBack: false } : transitions === true || transitions === undefined ? {} : transitions);
  if (!own) return rules;
  return rules ? bothRules(own, rules) : own;
}

/** Rules that keep to both: `first`'s, then `then`'s over the cost `first`
 * gave the step. A state is the two, and its id theirs. */
export function bothRules<A, B>(first: Rules<A>, then: Rules<B>): Rules<{ a: A; b: B; id?: string }> {
  return {
    start: (v) => ({ a: first.start(v), b: then.start(v) }),
    id: (s) => (s.id ??= `${first.id(s.a)}|${then.id(s.b)}`),
    step(state, step) {
      const r = first.step(state.a, step);
      if (!r) return null;
      const given = step.cost;
      if (r.cost !== undefined) step.cost = r.cost;
      try {
        const s = then.step(state.b, step);
        if (!s) return null;
        return { state: { a: r.state, b: s.state }, cost: s.cost ?? r.cost ?? given };
      } finally {
        step.cost = given;
      }
    },
  };
}
