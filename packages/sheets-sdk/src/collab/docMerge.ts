// Copied from the Formstr Sheets app (src/lib/collab/docMerge.ts); keep the two the same.
// Merging two whole documents (docs/collaboration.md, "Merging"): the same rules as the store-level merge
// (collab/merge.ts), for code that holds sheets as documents — the SDK, and anything that never opens a grid.
// Tested to agree with the store-level merge on random edits (docMerge.test.ts).

import type { WorkbookCell, WorkbookDocument, WorkbookSheet } from "../format/workbook";
import { legacyCols, legacyRows, padCols, padRuns, rowCountOf, type RowRun } from "../format/ids";
import { colAxisOf, colsOfAxis, theirsWins } from "./rules";
import type { TabLayout } from "./tabLayout";
import { ArrayAxis, RunAxis, formulaFromIds, formulaToIds, hasIdRefs, type TabAxes } from "../format/idRefs";
import { compareStamps, type Stamp } from "./hlc";
import { fromIdLayout, mergeLayouts, toIdLayout } from "./layoutMerge";
import { idLookup, mergeAxis, positionLookup, withImplicitOrigins, type AxisState } from "./order";

const TAB_FIELDS = ["name", "color", "hidden", "order", "showGridLines"] as const;
const LAYOUT_FIELDS = ["columnWidths", "rowHeights", "hiddenRows", "hiddenColumns", "frozen", "conditionalFormats", "filter", "merges", "borders", "images"] as const;
const newer = (mine: Stamp | undefined, theirs: Stamp | undefined) => compareStamps(theirs, mine) > 0;

/**
 * The rows that have ids. Rows past them are blank filler (a tab shows at least so many rows) and are not part of the
 * merge: their number is kept as the larger of the two sides (see `trailing`). A sheet from before ids has legacy ids.
 */
const rowsOf = (sheet: WorkbookSheet): RowRun[] => (sheet.rowIds ? sheet.rowIds.map((run) => [...run] as RowRun) : legacyRows(0, sheet.rowCount));
const trailing = (sheet: WorkbookSheet) => Math.max(0, sheet.rowCount - rowCountOf(rowsOf(sheet)));
/** Rows with ids, padded to the row count: for formulas, which may name blank rows past the stored ones. */
const formulaRows = (sheet: WorkbookSheet): RowRun[] => padRuns(rowsOf(sheet), sheet.rowCount);
/** Columns with ids; columns past them are blank filler, like rows (see rowsOf). */
const colsOf = (sheet: WorkbookSheet): string[] => (sheet.colIds ? sheet.colIds.slice(0, Math.max(sheet.colCount, 0)) : legacyCols(sheet.colCount));
const blankCols = (sheet: WorkbookSheet) => Math.max(0, sheet.colCount - colsOf(sheet).length);
/** Columns padded to the column count: for formulas, which may name blank columns. */
const formulaCols = (sheet: WorkbookSheet): string[] => padCols(colsOf(sheet), sheet.colCount);

function axesOf(doc: WorkbookDocument): TabAxes[] {
  return doc.sheets.map((sheet) => ({ id: sheet.id, name: sheet.name, rows: new RunAxis(formulaRows(sheet)), cols: new ArrayAxis(formulaCols(sheet)) }));
}

/** The document's cells keyed by row id and column id, formulas in id form. */
function cellsById(doc: WorkbookDocument, sheet: WorkbookSheet, tabs: TabAxes[]): Map<string, WorkbookCell> {
  const rowId = idLookup(rowsOf(sheet));
  const cols = colsOf(sheet);
  const out = new Map<string, WorkbookCell>();
  for (const [key, cell] of Object.entries(sheet.cells)) {
    const sep = key.indexOf(":");
    const row = rowId(Number(key.slice(0, sep)));
    const col = cols[Number(key.slice(sep + 1))];
    if (!row || !col) continue;
    out.set(`${row}|${col}`, cell.formula ? { ...cell, formula: formulaToIds(cell.formula.replace(/^=/, ""), { tabs, current: sheet.id }) } : cell);
  }
  void doc;
  return out;
}

function rowAxis(sheet: WorkbookSheet): AxisState {
  return withImplicitOrigins({ order: rowsOf(sheet), deleted: (sheet.seq?.rows?.d ?? []).map((run) => [...run] as RowRun), origins: { ...(sheet.seq?.rows?.o ?? {}) } });
}

function layoutOf(sheet: WorkbookSheet): TabLayout {
  const layout: TabLayout = {};
  for (const field of LAYOUT_FIELDS) if (sheet[field] !== undefined) (layout as Record<string, unknown>)[field] = sheet[field];
  return layout;
}

/** Merges `theirs` into `mine`. Formulas in both are A1 text relative to their own document; so are the result's. */
export function mergeDocuments(mine: WorkbookDocument, theirs: WorkbookDocument): WorkbookDocument {
  const myAxes = axesOf(mine);
  const theirAxes = axesOf(theirs);
  const myTitleStamp = mine.collab?.stamps?.title;
  const theirTitleStamp = theirs.collab?.stamps?.title;
  const titleFromThem = newer(myTitleStamp, theirTitleStamp);
  const deletedTabs = { ...(mine.collab?.stamps?.deletedTabs ?? {}), ...(theirs.collab?.stamps?.deletedTabs ?? {}) };
  for (const [id, stamp] of Object.entries(mine.collab?.stamps?.deletedTabs ?? {})) if (!newer(stamp, deletedTabs[id])) deletedTabs[id] = stamp;

  type Merged = { sheet: WorkbookSheet; cells: Map<string, WorkbookCell>; rows: RowRun[]; cols: string[]; blank: number; blankCols: number };
  const merged: Merged[] = [];
  const theirById = new Map(theirs.sheets.map((sheet) => [sheet.id, sheet]));
  const myIds = new Set(mine.sheets.map((sheet) => sheet.id));

  for (const sheet of mine.sheets) {
    if (deletedTabs[sheet.id]) continue;
    const other = theirById.get(sheet.id);
    const mineCells = cellsById(mine, sheet, myAxes);
    if (!other) {
      merged.push({ sheet: structuredClone(sheet), cells: mineCells, rows: rowsOf(sheet), cols: colsOf(sheet), blank: trailing(sheet), blankCols: blankCols(sheet) });
      continue;
    }
    // Tab properties: newest stamp per field.
    const st: Record<string, Stamp> = { ...(sheet.st ?? {}) };
    const meta: Partial<WorkbookSheet> = {};
    for (const field of TAB_FIELDS) {
      if (!newer(sheet.st?.[field], other.st?.[field])) continue;
      st[field] = other.st?.[field] as Stamp;
      (meta as Record<string, unknown>)[field] = other[field];
    }
    // Order.
    const rows = mergeAxis([rowAxis(sheet), rowAxis(other)]);
    const cols = colsOfAxis(mergeAxis([colAxisOf(colsOf(sheet), sheet.seq), colAxisOf(colsOf(other), other.seq)]));
    // Cells: newest stamp wins; cells whose row or column is gone are dropped.
    const cells = new Map(mineCells);
    for (const [key, cell] of cellsById(theirs, other, theirAxes)) {
      const have = cells.get(key);
      if (!have || theirsWins(have, cell)) cells.set(key, cell);
    }
    // Layout.
    const layout = mergeLayouts(
      { layout: toIdLayout(layoutOf(sheet), { rowId: idLookup(rowsOf(sheet)), colId: (i) => colsOf(sheet)[i] }), lt: sheet.lt ?? {} },
      { layout: toIdLayout(layoutOf(other), { rowId: idLookup(rowsOf(other)), colId: (i) => colsOf(other)[i] }), lt: other.lt ?? {} },
    );
    const colAt = new Map(cols.ids.map((id, i) => [id, i]));
    const positions = fromIdLayout(layout.layout, { rowIndex: positionLookup(rows.order), colIndex: (id) => colAt.get(id) ?? -1 });
    const next: WorkbookSheet = { ...structuredClone(sheet), ...meta, st, seq: { rows: { o: rows.origins, d: rows.deleted }, cols: cols.seq }, lt: layout.lt };
    for (const field of LAYOUT_FIELDS) delete (next as unknown as Record<string, unknown>)[field];
    Object.assign(next, positions);
    merged.push({ sheet: next, cells, rows: rows.order, cols: cols.ids, blank: Math.max(trailing(sheet), trailing(other)), blankCols: Math.max(blankCols(sheet), blankCols(other)) });
  }
  // Tabs only they have.
  for (const sheet of theirs.sheets) {
    if (myIds.has(sheet.id) || deletedTabs[sheet.id]) continue;
    merged.push({ sheet: structuredClone(sheet), cells: cellsById(theirs, sheet, theirAxes), rows: rowsOf(sheet), cols: colsOf(sheet), blank: trailing(sheet), blankCols: blankCols(sheet) });
  }
  merged.sort((x, y) => x.sheet.order - y.sheet.order || (x.sheet.id < y.sheet.id ? -1 : 1));

  // Back to positions in the merged order, formulas back to A1 against the merged axes.
  const tabs: TabAxes[] = merged.map(({ sheet, rows, cols, blank, blankCols: extra }) => ({ id: sheet.id, name: sheet.name, rows: new RunAxis(padRuns(rows, rowCountOf(rows) + blank)), cols: new ArrayAxis(padCols(cols, cols.length + extra)) }));
  const sheets: WorkbookSheet[] = merged.map(({ sheet, cells, rows, cols, blank, blankCols: extra }, order) => {
    const rowAt = positionLookup(rows);
    const colAt = new Map(cols.map((id, i) => [id, i]));
    const out: Record<string, WorkbookCell> = {};
    for (const [key, cell] of cells) {
      const sep = key.indexOf("|");
      const row = rowAt(key.slice(0, sep));
      const col = colAt.get(key.slice(sep + 1)) ?? -1;
      if (row < 0 || col < 0) continue;
      out[`${row}:${col}`] = cell.formula && hasIdRefs(cell.formula) ? { ...cell, formula: formulaFromIds(cell.formula, { tabs, current: sheet.id }) } : cell;
    }
    return { ...sheet, order, cells: out, rowIds: rows, colIds: cols, rowCount: rowCountOf(rows) + blank, colCount: cols.length + extra };
  });

  const stamps = {
    ...(titleFromThem ? { title: theirTitleStamp } : myTitleStamp ? { title: myTitleStamp } : {}),
    ...(Object.keys(deletedTabs).length ? { deletedTabs } : {}),
  };
  return {
    ...mine,
    title: titleFromThem ? theirs.title : mine.title,
    activeSheetId: sheets.some((sheet) => sheet.id === mine.activeSheetId) ? mine.activeSheetId : (sheets[0]?.id ?? mine.activeSheetId),
    sheets,
    collab: { ...(mine.collab ?? {}), ...(Object.keys(stamps).length ? { stamps } : {}) },
  };
}
