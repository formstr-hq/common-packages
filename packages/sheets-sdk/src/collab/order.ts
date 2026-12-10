// Copied from the Formstr Sheets app (src/lib/collab/order.ts); keep the two the same.
// The order of rows (or columns) when several people insert and delete them (docs/collaboration.md, Merging 3).
//
// Rows have stable ids held as runs `[tag, start, length]`: a fresh 1 GB import is one run and each insert adds one.
// Every inserted run remembers its ORIGIN, the id it was inserted after (`""` = the top), and the stamp of the
// insert. Deleted ids are kept as invisible placeholders, so origins that point at them still resolve. The order is
// then a pure function of the union of everyone's runs, origins and deletions:
//
//   a run comes right after its origin; runs inserted after the same id are ordered newest first (then by id);
//   within a run, ids follow each other.
//
// (This is RGA, the sequence CRDT, on runs instead of single ids.) Because merging is a union of sets followed by
// that function, it is commutative, associative and idempotent: any number of writers converge, in any order.
// Everything works on runs and interval sets, so the cost follows the number of insert actions, never the rows.

import type { RowRun } from "../format/ids";
import { compareStamps, type Stamp } from "./hlc";

/** Ids as interval sets per tag: sorted, non-overlapping, half-open `[start, end)`. */
export type IdSet = Map<string, [number, number][]>;

/** Origin of each inserted run, by the run's first id: `[origin id or "", stamp of the insert]`. */
export type Origins = Record<string, [origin: string, stamp: Stamp]>;

/** One version's view of an axis. */
export interface AxisState {
  /** The visible ids, in order. */
  order: RowRun[];
  /** Ids deleted so far (they stay as placeholders for the origins that point at them). */
  deleted: RowRun[];
  origins: Origins;
}

// ---- interval sets -----------------------------------------------------------------------------------------------

export function idSetOf(runs: readonly RowRun[]): IdSet {
  const byTag = new Map<string, [number, number][]>();
  for (const [tag, start, length] of runs) {
    if (length <= 0) continue;
    let list = byTag.get(tag);
    if (!list) byTag.set(tag, (list = []));
    list.push([start, start + length]);
  }
  for (const list of byTag.values()) {
    list.sort((x, y) => x[0] - y[0]);
    let w = 0;
    for (let r = 1; r < list.length; r++) {
      if (list[r][0] <= list[w][1]) list[w][1] = Math.max(list[w][1], list[r][1]);
      else list[++w] = list[r];
    }
    list.length = w + 1;
  }
  return byTag;
}

export function runsOfIdSet(set: IdSet): RowRun[] {
  const out: RowRun[] = [];
  for (const [tag, list] of [...set].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))) for (const [start, end] of list) out.push([tag, start, end - start]);
  return out;
}

export function idSetHas(set: IdSet, tag: string, n: number): boolean {
  const list = set.get(tag);
  if (!list) return false;
  let lo = 0;
  let hi = list.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (n < list[mid][0]) hi = mid - 1;
    else if (n >= list[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Splits a run into consecutive pieces each entirely inside or entirely outside `set`. */
export function splitBySet(run: RowRun, set: IdSet): { run: RowRun; inside: boolean }[] {
  const [tag, start, length] = run;
  const end = start + length;
  const list = set.get(tag);
  if (!list || list.length === 0) return [{ run, inside: false }];
  let lo = 0;
  let hi = list.length - 1;
  let first = list.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid][1] > start) {
      first = mid;
      hi = mid - 1;
    } else lo = mid + 1;
  }
  const out: { run: RowRun; inside: boolean }[] = [];
  let at = start;
  for (let i = first; i < list.length && list[i][0] < end; i++) {
    const [s, e] = list[i];
    if (s > at) out.push({ run: [tag, at, s - at], inside: false });
    const from = Math.max(at, s);
    const to = Math.min(end, e);
    if (to > from) out.push({ run: [tag, from, to - from], inside: true });
    at = Math.max(at, to);
  }
  if (at < end) out.push({ run: [tag, at, end - at], inside: false });
  return out;
}

/** The runs without the ids in `set`. */
export function subtractIdSet(runs: readonly RowRun[], set: IdSet): RowRun[] {
  const out: RowRun[] = [];
  for (const run of runs) for (const piece of set.size ? splitBySet(run, set) : [{ run, inside: false }]) if (!piece.inside) pushRun(out, piece.run);
  return out;
}

export function pushRun(out: RowRun[], run: readonly [string, number, number]): void {
  const [tag, start, length] = run;
  if (length <= 0) return;
  const last = out[out.length - 1];
  if (last && last[0] === tag && last[1] + last[2] === start) last[2] += length;
  else out.push([tag, start, length]);
}

const parseId = (id: string): [string, number] => {
  const dot = id.lastIndexOf(".");
  return [id.slice(0, dot), Number(id.slice(dot + 1))];
};

// ---- origins for a version that has none ---------------------------------------------------------------------------

/**
 * Origins for runs that have none (sheets from before collaboration, or a version's untracked runs): each such
 * run is placed after whatever precedes it in this order, with no stamp (older than any real insert), which
 * reproduces the order exactly.
 */
export function withImplicitOrigins(state: AxisState): AxisState {
  const origins: Origins = { ...state.origins };
  let prev = "";
  for (const [tag, start, length] of state.order) {
    const key = `${tag}.${start}`;
    // Continuing the previous run's counters needs no origin (the chain covers it).
    if (!(key in origins) && !(prev === `${tag}.${start - 1}`)) origins[key] = [prev, ""];
    prev = `${tag}.${start + length - 1}`;
  }
  return { ...state, origins };
}

// ---- the order ------------------------------------------------------------------------------------------------------

interface Piece {
  tag: string;
  start: number;
  length: number;
  /** Id of the parent piece's last id ("" = top). */
  parent: string;
  stamp: Stamp;
}

/**
 * Merges any number of versions of an axis into one: the union of their ids, deletions and origins, ordered by the
 * rule above. The result's `order` holds only visible ids.
 */
export function mergeAxis(states: readonly AxisState[]): AxisState {
  // 1. Everything known: visible and deleted ids, all origins.
  const allRuns: RowRun[] = [];
  const deletedRuns: RowRun[] = [];
  const origins: Origins = {};
  for (const state of states) {
    allRuns.push(...state.order, ...state.deleted);
    deletedRuns.push(...state.deleted);
    for (const [key, value] of Object.entries(state.origins)) {
      const known = origins[key];
      // The same run is minted once, so its origin is the same everywhere; keep the smallest if not (deterministic).
      if (!known || value[0] < known[0] || (value[0] === known[0] && compareStamps(value[1], known[1]) < 0)) origins[key] = value;
    }
  }
  const all = idSetOf(allRuns);
  const deleted = idSetOf(deletedRuns);

  // 2. Cut the ids into pieces: a piece starts where an origin is recorded and ends where some origin points.
  const starts = new Map<string, number[]>();
  const ends = new Map<string, number[]>();
  const mark = (map: Map<string, number[]>, tag: string, n: number) => {
    let list = map.get(tag);
    if (!list) map.set(tag, (list = []));
    list.push(n);
  };
  for (const [key, [origin]] of Object.entries(origins)) {
    const [tag, n] = parseId(key);
    if (idSetHas(all, tag, n)) mark(starts, tag, n);
    if (origin) {
      const [otag, on] = parseId(origin);
      if (idSetHas(all, otag, on)) mark(ends, otag, on);
    }
  }
  for (const list of [...starts.values(), ...ends.values()]) list.sort((x, y) => x - y);

  const pieces: Piece[] = [];
  const byLastId = new Map<string, Piece>();
  for (const [tag, intervals] of all) {
    const s = starts.get(tag) ?? [];
    const e = ends.get(tag) ?? [];
    for (const [lo, hi] of intervals) {
      // Cut points inside [lo, hi): before every recorded start, after every origin target.
      const cuts = new Set<number>([lo, hi]);
      for (const n of s) if (n > lo && n < hi) cuts.add(n);
      for (const n of e) if (n + 1 > lo && n + 1 < hi) cuts.add(n + 1);
      const sorted = [...cuts].sort((x, y) => x - y);
      for (let i = 0; i + 1 < sorted.length; i++) {
        const start = sorted[i];
        const length = sorted[i + 1] - start;
        const own = origins[`${tag}.${start}`];
        // A piece without an origin of its own continues the ids before it (same insert, same stamp) when they exist.
        const piece: Piece = own
          ? { tag, start, length, parent: own[0], stamp: own[1] }
          : idSetHas(all, tag, start - 1)
            ? { tag, start, length, parent: `${tag}.${start - 1}`, stamp: "" }
            : { tag, start, length, parent: "", stamp: "" };
        pieces.push(piece);
        byLastId.set(`${tag}.${start + length - 1}`, piece);
      }
    }
  }
  // A chained piece inherits the stamp of the insert it continues, so it sorts among its siblings like that insert.
  const ownStamp = (piece: Piece): Stamp => {
    let at: Piece | undefined = piece;
    for (let guard = 0; at && guard < 1_000_000; guard++) {
      if (origins[`${at.tag}.${at.start}`]) return origins[`${at.tag}.${at.start}`][1];
      if (!idSetHas(all, at.tag, at.start - 1)) return "";
      at = byLastId.get(`${at.tag}.${at.start - 1}`);
    }
    return "";
  };
  for (const piece of pieces) if (!origins[`${piece.tag}.${piece.start}`]) piece.stamp = ownStamp(piece);

  // 3. Children of every id, newest first, then by id (the same on every client).
  const children = new Map<string, Piece[]>();
  for (const piece of pieces) {
    // An origin that is not known at all (a version we never received deleted it before we saw it) means the top.
    const parent = piece.parent && byLastId.has(piece.parent) ? piece.parent : "";
    let list = children.get(parent);
    if (!list) children.set(parent, (list = []));
    list.push(piece);
  }
  for (const list of children.values()) {
    list.sort((x, y) => -compareStamps(x.stamp, y.stamp) || (x.tag === y.tag ? y.start - x.start : x.tag < y.tag ? 1 : -1));
  }

  // 4. Depth-first from the top; deleted ids are skipped in the visible order.
  const order: RowRun[] = [];
  const stack: Piece[] = [...(children.get("") ?? [])].reverse();
  while (stack.length > 0) {
    const piece = stack.pop() as Piece;
    for (const part of deleted.size ? splitBySet([piece.tag, piece.start, piece.length], deleted) : [{ run: [piece.tag, piece.start, piece.length] as RowRun, inside: false }]) {
      if (!part.inside) pushRun(order, part.run);
    }
    const kids = children.get(`${piece.tag}.${piece.start + piece.length - 1}`);
    if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  return { order, deleted: runsOfIdSet(deleted), origins };
}

/** Position of a row id in an order (-1 when absent), by binary search over the runs. */
export function positionLookup(runs: readonly RowRun[]): (id: string) => number {
  const byTag = new Map<string, [start: number, end: number, at: number][]>();
  let at = 0;
  for (const [tag, start, length] of runs) {
    let list = byTag.get(tag);
    if (!list) byTag.set(tag, (list = []));
    list.push([start, start + length, at]);
    at += length;
  }
  for (const list of byTag.values()) list.sort((x, y) => x[0] - y[0]);
  return (id: string) => {
    const dot = id.lastIndexOf(".");
    if (dot < 0) return -1;
    const list = byTag.get(id.slice(0, dot));
    if (!list) return -1;
    const n = Number(id.slice(dot + 1));
    let lo = 0;
    let hi = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (n < list[mid][0]) hi = mid - 1;
      else if (n >= list[mid][1]) lo = mid + 1;
      else return list[mid][2] + (n - list[mid][0]);
    }
    return -1;
  };
}

/** Id of the row at each position, by binary search over the runs. */
export function idLookup(runs: readonly RowRun[]): (index: number) => string | undefined {
  const starts: number[] = [];
  let at = 0;
  for (const [, , length] of runs) {
    starts.push(at);
    at += length;
  }
  return (index: number) => {
    if (index < 0 || index >= at) return undefined;
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    const [tag, start] = runs[lo];
    return `${tag}.${start + (index - starts[lo])}`;
  };
}

// ---- local edits ----------------------------------------------------------------------------------------------------

/** Records an insert of `inserted` right after visible id `after` ("" = the top). */
export function noteInsert(origins: Origins, inserted: RowRun, after: string, stamp: Stamp): Origins {
  return { ...origins, [`${inserted[0]}.${inserted[1]}`]: [after, stamp] };
}
