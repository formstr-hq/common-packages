// Copied from the Formstr Sheets app (src/lib/collab/layoutMerge.ts); keep the two the same.
// Merging what a tab looks like (docs/collaboration.md, "Merging" 5).
//
// A tab's layout names rows and columns by position (column 3 is 120 px wide, rows 5-9 are merged), and positions
// differ between versions once rows are inserted or deleted. So each version's layout is first turned into ids
// (using that version's own order), merged by stamp, and turned back into positions in the merged order.
// Sizes and hidden flags are stamped per column/row (`w:<id>`, `h:<id>`, `hr:<id>`, `hc:<id>`), everything else per
// key, so two people resizing different columns both keep their change.

import type { TabLayout } from "./tabLayout";
import { canonicalJson } from "../format/codec";
import { compareStamps, type Stamp } from "./hlc";

type Range = { r1: number; c1: number; r2: number; c2: number };
type IdRange = { r1: string; c1: string; r2: string; c2: string };

/** A layout with every position replaced by an id. Unknown keys pass through. */
export interface IdLayout {
  columnWidths?: Record<string, number>;
  rowHeights?: Record<string, number>;
  hiddenRows?: string[];
  hiddenColumns?: string[];
  frozen?: TabLayout["frozen"];
  merges?: { r1: string; c1: string; r2: string; c2: string }[];
  borders?: (Omit<NonNullable<TabLayout["borders"]>[number], keyof Range> & IdRange)[];
  conditionalFormats?: (Omit<NonNullable<TabLayout["conditionalFormats"]>[number], "ranges"> & { ranges: IdRange[] })[];
  images?: (Omit<NonNullable<TabLayout["images"]>[number], "row" | "col"> & { row: string; col: string })[];
  filter?: Omit<NonNullable<TabLayout["filter"]>, "col" | "hidden"> & { col: string; hidden: string[] };
}

export interface Axes {
  rowId(index: number): string | undefined;
  colId(index: number): string | undefined;
}

export interface Positions {
  rowIndex(id: string): number;
  colIndex(id: string): number;
}

const MERGED_KEYS = ["columnWidths", "rowHeights", "hiddenRows", "hiddenColumns", "frozen", "merges", "borders", "conditionalFormats", "images", "filter"] as const;

function idRange(range: Range, axes: Axes): IdRange | null {
  const r1 = axes.rowId(range.r1);
  const r2 = axes.rowId(range.r2);
  const c1 = axes.colId(range.c1);
  const c2 = axes.colId(range.c2);
  return r1 && r2 && c1 && c2 ? { r1, c1, r2, c2 } : null;
}

function posRange(range: IdRange, at: Positions): Range | null {
  const r1 = at.rowIndex(range.r1);
  const r2 = at.rowIndex(range.r2);
  const c1 = at.colIndex(range.c1);
  const c2 = at.colIndex(range.c2);
  return r1 >= 0 && r2 >= r1 && c1 >= 0 && c2 >= c1 ? { r1, c1, r2, c2 } : null;
}

export function toIdLayout(layout: TabLayout, axes: Axes): IdLayout {
  const out: IdLayout = {};
  if (layout.columnWidths) {
    out.columnWidths = {};
    for (const [index, width] of Object.entries(layout.columnWidths)) {
      const id = axes.colId(Number(index));
      if (id) out.columnWidths[id] = width;
    }
  }
  if (layout.rowHeights) {
    out.rowHeights = {};
    for (const [index, height] of Object.entries(layout.rowHeights)) {
      const id = axes.rowId(Number(index));
      if (id) out.rowHeights[id] = height;
    }
  }
  if (layout.hiddenRows) out.hiddenRows = layout.hiddenRows.flatMap((i) => axes.rowId(i) ?? []);
  if (layout.hiddenColumns) out.hiddenColumns = layout.hiddenColumns.flatMap((i) => axes.colId(i) ?? []);
  if (layout.frozen) out.frozen = { ...layout.frozen };
  if (layout.merges) {
    out.merges = layout.merges.flatMap((m) => idRange({ r1: m.r, c1: m.c, r2: m.r + m.rs - 1, c2: m.c + m.cs - 1 }, axes) ?? []);
  }
  if (layout.borders) {
    out.borders = layout.borders.flatMap((b) => {
      const range = idRange(b, axes);
      return range ? [{ ...b, ...range }] : [];
    });
  }
  if (layout.conditionalFormats) {
    out.conditionalFormats = layout.conditionalFormats.map((rule) => ({ ...rule, ranges: rule.ranges.flatMap((r) => idRange(r, axes) ?? []) }));
  }
  if (layout.images) {
    out.images = layout.images.flatMap((image) => {
      const row = axes.rowId(image.row);
      const col = axes.colId(image.col);
      return row && col ? [{ ...image, row, col }] : [];
    });
  }
  if (layout.filter) {
    const col = axes.colId(layout.filter.col);
    if (col) out.filter = { ...layout.filter, col, hidden: layout.filter.hidden.flatMap((i) => axes.rowId(i) ?? []) };
  }
  return out;
}

export function fromIdLayout(layout: IdLayout, at: Positions): Partial<TabLayout> {
  const out: Partial<TabLayout> = {};
  const record = (map: Record<string, number> | undefined, index: (id: string) => number) => {
    if (!map) return undefined;
    const result: Record<number, number> = {};
    for (const [id, size] of Object.entries(map)) {
      const i = index(id);
      if (i >= 0) result[i] = size;
    }
    return Object.keys(result).length > 0 ? result : undefined;
  };
  const list = (ids: string[] | undefined, index: (id: string) => number) => {
    const result = (ids ?? []).map(index).filter((i) => i >= 0);
    return result.length > 0 ? result.sort((x, y) => x - y) : undefined;
  };
  out.columnWidths = record(layout.columnWidths, at.colIndex);
  out.rowHeights = record(layout.rowHeights, at.rowIndex);
  out.hiddenRows = list(layout.hiddenRows, at.rowIndex);
  out.hiddenColumns = list(layout.hiddenColumns, at.colIndex);
  if (layout.frozen) out.frozen = { ...layout.frozen };
  const merges = (layout.merges ?? []).flatMap((m) => {
    const r = posRange(m, at);
    return r && (r.r2 > r.r1 || r.c2 > r.c1) ? [{ r: r.r1, c: r.c1, rs: r.r2 - r.r1 + 1, cs: r.c2 - r.c1 + 1 }] : [];
  });
  if (merges.length) out.merges = merges;
  const borders = (layout.borders ?? []).flatMap((b) => {
    const r = posRange(b, at);
    return r ? [{ ...b, ...r }] : [];
  });
  if (borders.length) out.borders = borders;
  const rules = (layout.conditionalFormats ?? []).flatMap((rule) => {
    const ranges = rule.ranges.flatMap((r) => posRange(r, at) ?? []);
    return ranges.length ? [{ ...rule, ranges }] : [];
  });
  if (rules.length) out.conditionalFormats = rules;
  const images = (layout.images ?? []).flatMap((image) => {
    const row = at.rowIndex(image.row);
    const col = at.colIndex(image.col);
    return row >= 0 && col >= 0 ? [{ ...image, row, col }] : [];
  });
  if (images.length) out.images = images;
  if (layout.filter) {
    const col = at.colIndex(layout.filter.col);
    if (col >= 0) out.filter = { ...layout.filter, col, hidden: list(layout.filter.hidden, at.rowIndex) ?? [] };
  }
  for (const key of Object.keys(out) as (keyof TabLayout)[]) if (out[key] === undefined) delete out[key];
  return out;
}

/** Does b's entry win over a's? Newer stamp; equal stamps: the larger content (the same on every client). */
function bWins(stampA: Stamp | undefined, valueA: unknown, stampB: Stamp | undefined, valueB: unknown): boolean {
  const order = compareStamps(stampB, stampA);
  if (order !== 0) return order > 0;
  return canonicalJson(valueB ?? null) > canonicalJson(valueA ?? null);
}

/** Merges two versions' layouts (in id form) and their stamps. Commutative and idempotent. */
export function mergeLayouts(
  a: { layout: IdLayout; lt: Record<string, Stamp> },
  b: { layout: IdLayout; lt: Record<string, Stamp> },
): { layout: IdLayout; lt: Record<string, Stamp> } {
  const layout: IdLayout = {};
  const lt: Record<string, Stamp> = {};
  const keep = (key: string, stamp: Stamp | undefined) => {
    if (stamp) lt[key] = stamp;
  };

  // Sizes, per column / row.
  for (const [key, prefix] of [["columnWidths", "w"], ["rowHeights", "h"]] as const) {
    const ids = new Set([...Object.keys(a.layout[key] ?? {}), ...Object.keys(b.layout[key] ?? {})]);
    for (const stampKey of [...Object.keys(a.lt), ...Object.keys(b.lt)]) if (stampKey.startsWith(`${prefix}:`)) ids.add(stampKey.slice(prefix.length + 1));
    const result: Record<string, number> = {};
    for (const id of ids) {
      const sa = a.lt[`${prefix}:${id}`];
      const sb = b.lt[`${prefix}:${id}`];
      const va = a.layout[key]?.[id];
      const vb = b.layout[key]?.[id];
      const winner = bWins(sa, va, sb, vb) ? vb : va;
      keep(`${prefix}:${id}`, bWins(sa, va, sb, vb) ? sb : sa);
      if (winner !== undefined) result[id] = winner;
    }
    if (Object.keys(result).length) layout[key] = result;
  }

  // Hidden rows and columns, per id.
  for (const [key, prefix] of [["hiddenRows", "hr"], ["hiddenColumns", "hc"]] as const) {
    const inA = new Set(a.layout[key] ?? []);
    const inB = new Set(b.layout[key] ?? []);
    const ids = new Set([...inA, ...inB]);
    for (const stampKey of [...Object.keys(a.lt), ...Object.keys(b.lt)]) if (stampKey.startsWith(`${prefix}:`)) ids.add(stampKey.slice(prefix.length + 1));
    const result: string[] = [];
    for (const id of ids) {
      const sa = a.lt[`${prefix}:${id}`];
      const sb = b.lt[`${prefix}:${id}`];
      const wins = bWins(sa, inA.has(id), sb, inB.has(id));
      keep(`${prefix}:${id}`, wins ? sb : sa);
      if (wins ? inB.has(id) : inA.has(id)) result.push(id);
    }
    if (result.length) layout[key] = result;
  }

  // Everything else, per key.
  for (const key of MERGED_KEYS) {
    if (key === "columnWidths" || key === "rowHeights" || key === "hiddenRows" || key === "hiddenColumns") continue;
    const wins = bWins(a.lt[key], a.layout[key], b.lt[key], b.layout[key]);
    const value = wins ? b.layout[key] : a.layout[key];
    keep(key, wins ? b.lt[key] : a.lt[key]);
    if (value !== undefined) (layout as Record<string, unknown>)[key] = structuredClone(value);
  }
  return { layout, lt };
}
