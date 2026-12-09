// Reading and writing cells by A1 address, and recalculating formulas, on an in-memory workbook.
//
// In memory a tab's cells are keyed "<row>:<col>" (zero-based). Typed input is stored the way the app's
// grid stores it (BigSheetStore.parseInput): numbers become numbers, everything else stays text. A
// formula is stored without its "=", next to its computed value, because the app shows stored values
// and does not recalculate on open.

import { cellDisplay } from "./format/display";
import { DEFAULT_COLS, DEFAULT_ROWS } from "./constants";
import { randomId } from "./format/random";
import { WORKBOOK_SCHEMA, WORKBOOK_VERSION, type CellPrimitive, type WorkbookCell, type WorkbookDocument, type WorkbookSheet } from "./format/workbook";
import { Engine, FormulaError, columnIndex, columnName, type CellValue } from "./formula";

export { columnIndex, columnName };

/** What a caller may write into a cell: a value, or a string starting with "=" for a formula. null clears it. */
export type CellInput = string | number | boolean | null;

export interface CellAddress {
  row: number;
  col: number;
}

export interface CellRange {
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

/** "B7" → { row: 6, col: 1 }. Accepts "$B$7". */
export function parseCell(ref: string): CellAddress {
  const match = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(ref.trim());
  if (!match || Number(match[2]) < 1) throw new Error(`"${ref}" is not a cell address like B7.`);
  return { row: Number(match[2]) - 1, col: columnIndex(match[1]) };
}

/** "A1:C10", "B7", "A:C" (whole columns, up to `bounds`) or "2:5" (whole rows). Corners may come in any order. */
export function parseRange(ref: string, bounds?: { rows: number; cols: number }): CellRange {
  const [a, b = a] = ref.trim().split(":");
  const whole = (part: string, axis: "col" | "row") => (axis === "col" ? /^\$?[A-Za-z]{1,3}$/.test(part) : /^\$?\d+$/.test(part));
  if (whole(a, "col") && whole(b, "col")) {
    const c1 = columnIndex(a.replace("$", ""));
    const c2 = columnIndex(b.replace("$", ""));
    return { r1: 0, r2: Math.max(0, (bounds?.rows ?? DEFAULT_ROWS) - 1), c1: Math.min(c1, c2), c2: Math.max(c1, c2) };
  }
  if (whole(a, "row") && whole(b, "row")) {
    const r1 = Number(a.replace("$", "")) - 1;
    const r2 = Number(b.replace("$", "")) - 1;
    return { r1: Math.min(r1, r2), r2: Math.max(r1, r2), c1: 0, c2: Math.max(0, (bounds?.cols ?? DEFAULT_COLS) - 1) };
  }
  const from = parseCell(a);
  const to = parseCell(b);
  return { r1: Math.min(from.row, to.row), c1: Math.min(from.col, to.col), r2: Math.max(from.row, to.row), c2: Math.max(from.col, to.col) };
}

export function cellName(row: number, col: number): string {
  return `${columnName(col)}${row + 1}`;
}

/** A stored cell from input, keeping the previous cell's style (as typing into a cell does in the app). */
export function cellFromInput(input: CellInput, previous?: WorkbookCell): WorkbookCell | undefined {
  const style = previous?.style ? { style: previous.style } : {};
  if (input === null || (typeof input === "string" && input.trim() === "")) return previous?.style ? { ...style } : undefined;
  if (typeof input === "number" || typeof input === "boolean") return { value: input, ...style };
  const trimmed = input.trim();
  if (trimmed.startsWith("=") && trimmed.length > 1) return { formula: trimmed.slice(1), value: null, ...style };
  const isNumber = /^[-+]?[\d,]*\.?\d+(e[-+]?\d+)?$/i.test(trimmed);
  return { value: isNumber ? Number(trimmed.replace(/,/g, "")) : input, ...style };
}

/** What a cell shows: its formatted value ("$1,200.00", "TRUE", "#DIV/0!"). Empty string for an empty cell. */
export function displayOf(cell: WorkbookCell | undefined): string {
  return cell ? cellDisplay(cell) : "";
}

/** A cell's raw value for structured output: the number, text or boolean, or null when empty. */
export function valueOf(cell: WorkbookCell | undefined): CellPrimitive {
  return cell?.value ?? null;
}

/** Finds a tab by name (case-insensitive) or id; without one, the workbook's active tab. */
export function findTab(doc: WorkbookDocument, tab?: string): WorkbookSheet {
  if (tab === undefined || tab === "") return doc.sheets.find((sheet) => sheet.id === doc.activeSheetId) ?? doc.sheets[0];
  const wanted = tab.trim().toLowerCase();
  const found = doc.sheets.find((sheet) => sheet.id === tab || sheet.name.toLowerCase() === wanted);
  if (!found) throw new Error(`No tab named "${tab}". Tabs: ${doc.sheets.map((sheet) => sheet.name).join(", ")}.`);
  return found;
}

/** Last row and column (zero-based) that hold anything, or -1 for an empty tab. */
export function usedExtent(sheet: WorkbookSheet): { lastRow: number; lastCol: number } {
  let lastRow = -1;
  let lastCol = -1;
  for (const key of Object.keys(sheet.cells)) {
    const sep = key.indexOf(":");
    lastRow = Math.max(lastRow, Number(key.slice(0, sep)));
    lastCol = Math.max(lastCol, Number(key.slice(sep + 1)));
  }
  return { lastRow, lastCol };
}

/** Writes one cell, growing the tab when the cell lies past its edge. */
export function writeCell(sheet: WorkbookSheet, row: number, col: number, input: CellInput): void {
  const key = `${row}:${col}`;
  const next = cellFromInput(input, sheet.cells[key]);
  if (next) sheet.cells[key] = next;
  else delete sheet.cells[key];
  if (row + 1 > sheet.rowCount) sheet.rowCount = row + 1;
  if (col + 1 > sheet.colCount) sheet.colCount = col + 1;
}

/** A fresh tab, sized like the app's (200 x 26, or bigger to fit `rows`). */
export function newTab(name: string, order: number, rows: CellInput[][] = []): WorkbookSheet {
  const sheet: WorkbookSheet = { id: randomId(10), name, order, rowCount: DEFAULT_ROWS, colCount: DEFAULT_COLS, cells: {}, showGridLines: true };
  rows.forEach((values, r) => values.forEach((value, c) => writeCell(sheet, r, c, value)));
  return sheet;
}

/** A new workbook with the given tabs (one empty "Sheet 1" without any). */
export function newWorkbook(title: string, tabs: { name: string; rows?: CellInput[][] }[] = []): WorkbookDocument {
  const sheets = (tabs.length ? tabs : [{ name: "Sheet 1" }]).map((tab, order) => newTab(tab.name, order, tab.rows));
  const now = Date.now();
  return { schema: WORKBOOK_SCHEMA, version: WORKBOOK_VERSION, title, activeSheetId: sheets[0].id, createdAt: now, updatedAt: now, sheets };
}

/**
 * Recalculates every formula in the workbook and stores the results (the app's "Recalculate", F9).
 * Errors are stored as their code with type "error", the way the app stores them. Returns how many cells changed.
 */
export function recalculate(doc: WorkbookDocument): number {
  const byName = new Map(doc.sheets.map((sheet) => [sheet.name.toLowerCase(), sheet]));
  const tabOf = (name: string) => byName.get(name.toLowerCase());
  const constant = (cell: WorkbookCell | undefined): CellValue | undefined => {
    if (!cell || cell.formula || cell.value === undefined || cell.value === null) return undefined;
    if (cell.type === "error" && typeof cell.value === "string") return new FormulaError(cell.value as never);
    return cell.value;
  };
  const engine = new Engine({
    getConstant: (name, row, col) => constant(tabOf(name)?.cells[`${row}:${col}`]),
    extent: (name) => {
      const sheet = tabOf(name);
      return { rows: sheet?.rowCount ?? 0, cols: sheet?.colCount ?? 0 };
    },
    sheetNames: () => doc.sheets.map((sheet) => sheet.name),
  });
  for (const sheet of doc.sheets) {
    for (const [key, cell] of Object.entries(sheet.cells)) {
      if (!cell.formula) continue;
      const sep = key.indexOf(":");
      engine.setFormula(sheet.name, Number(key.slice(0, sep)), Number(key.slice(sep + 1)), `=${cell.formula.replace(/^=/, "")}`);
    }
  }
  engine.recalculateAll();
  engine.recalculate();
  let changed = 0;
  for (const { sheet: name, row, col, value } of engine.formulas()) {
    const sheet = tabOf(name);
    const cell = sheet?.cells[`${row}:${col}`];
    if (!sheet || !cell) continue;
    const error = value instanceof FormulaError;
    // Excel keeps 15 significant digits, so 0.1+0.2 shows as 0.3 (as the app rounds).
    const stored = error ? value.code : typeof value === "number" && Number.isFinite(value) ? Number(value.toPrecision(15)) : (value ?? null);
    if (cell.value === stored && (cell.type === "error") === error) continue;
    const { type, ...rest } = cell;
    const kind = error ? "error" : type === "error" ? undefined : type;
    sheet.cells[`${row}:${col}`] = { ...rest, value: stored, ...(kind ? { type: kind } : {}) };
    changed++;
  }
  return changed;
}
