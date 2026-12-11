// Copied from the Formstr Sheets app (src/lib/collab/rules.ts); keep the two the same.
// The merge rules every copy of a collaborative sheet applies the same way (docs/collaboration.md, "Merging"): which
// copy of a cell wins, what a cleared cell is, and how columns and recorded origins look to the order CRDT.
// Pure: shared by the editor's store, the document merge, and the SDK (which copies this file as it is).

import type { WorkbookCell } from "../format/workbook";
import type { RowRun } from "../format/ids";
import type { TabSeq } from "../format/workbook";
import { canonicalJson } from "../format/codec";
import { compareStamps, type Stamp } from "./hlc";
import { withImplicitOrigins, type AxisState } from "./order";

/** Does their copy of a cell win over mine? Newer stamp wins; equal stamps: the larger content (same on every client). */
export function theirsWins(mine: WorkbookCell, theirs: WorkbookCell): boolean {
  const order = compareStamps(theirs.t, mine.t);
  if (order !== 0) return order > 0;
  return canonicalJson(theirs) > canonicalJson(mine);
}

/**
 * Records where the id after an edit was before it (with no stamp: as old as the sheet), unless it already has an
 * origin. Without it, its origin would be read from the order (whatever precedes it), which differs between versions
 * once one of them inserts or deletes in front of it, and the merge could then move it.
 */
export function pinOrigin(origins: Record<string, [string, Stamp]>, id: string | undefined, before: string): void {
  if (id && !(id in origins)) origins[id] = [before, ""];
}

/** Columns as the order CRDT sees them: each column id is a run `[id, 0, 1]`. */
export function colAxisOf(ids: readonly string[], seq: TabSeq | undefined): AxisState {
  const origins: Record<string, [string, Stamp]> = {};
  for (const [id, [origin, stamp]] of Object.entries(seq?.cols?.o ?? {})) origins[`${id}.0`] = [origin ? `${origin}.0` : "", stamp];
  return withImplicitOrigins({ order: ids.map((id) => [id, 0, 1] as RowRun), deleted: (seq?.cols?.d ?? []).map((id) => [id, 0, 1] as RowRun), origins });
}

/** The column ids of a merged column axis, and its order record in TabSeq form. */
export function colsOfAxis(axis: AxisState): { ids: string[]; seq: NonNullable<TabSeq["cols"]> } {
  const o: Record<string, [string, Stamp]> = {};
  for (const [key, [origin, stamp]] of Object.entries(axis.origins)) o[key.slice(0, -2)] = [origin ? origin.slice(0, -2) : "", stamp];
  return { ids: axis.order.map((run) => run[0]), seq: { o, d: axis.deleted.map((run) => run[0]) } };
}

/** The cell without its stamp (to tell a real change from a re-stamp). */
export function withoutStamp(cell: WorkbookCell | undefined): WorkbookCell | undefined {
  if (!cell || cell.t === undefined) return cell;
  const { t: _t, ...rest } = cell;
  void _t;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/** The cell stamped with `stamp`; a cleared cell becomes a tombstone (`{ t }`). */
export function stamped(cell: WorkbookCell | undefined, stamp: Stamp): WorkbookCell {
  return cell ? { ...cell, t: stamp } : { t: stamp };
}

/** A cell that holds nothing but its stamp: it was cleared (see WorkbookCell.t). */
export function isTombstone(cell: WorkbookCell | undefined | null): boolean {
  return !!cell && cell.t !== undefined && Object.keys(cell).length === 1;
}
