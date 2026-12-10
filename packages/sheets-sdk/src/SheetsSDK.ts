import { SignerRequiredError, SheetNotFoundError, type NostrRuntime, type SheetsCtx, type SheetsSigner } from "./contracts";
import { DEFAULT_RELAYS } from "./constants";
import { SimplePoolRuntime } from "./runtime/pool";
import {
  cellName,
  displayOf,
  findTab,
  newTab,
  newWorkbook,
  parseCell,
  parseRange,
  usedExtent,
  valueOf,
  writeCell,
  type CellInput,
} from "./cells";
import type { CellPrimitive, WorkbookDocument } from "./format/workbook";
import { listEntries, parseCoordinate } from "./services/library";
import { createSheet, deleteSheet, openSheet, saveSheet, type OpenOptions, type OpenedSheet } from "./services/sheets";
import { entryFromShareLink, revokeAccess, setLinkEditing, shareLink, shareSheet } from "./services/sharing";
import type { LibraryEntry } from "./types";

export interface SheetsSDKOptions {
  /** Without one, sheets can still be read and edited from share links; the library, creating and sharing need it. */
  signer?: SheetsSigner;
  relays?: string[];
  runtime?: NostrRuntime;
  /** Blossom servers to store sheets on. Default: the user's own list (kind 10063), as the app uses it. */
  servers?: string[];
  fetch?: typeof fetch;
}

/** A sheet named by its coordinate (33460:<pubkey>:<id>), its id, a share link, or an entry already in hand. */
export type SheetRef = string | LibraryEntry;

export interface TabSummary {
  id: string;
  name: string;
  rows: number;
  cols: number;
  /** The used area, as "A1:F20" (null for an empty tab). */
  used: string | null;
}

export interface RangeRead {
  tab: string;
  range: string;
  /** Raw values, row by row (numbers stay numbers). */
  values: CellPrimitive[][];
  /** What each cell shows, formatted like the app shows it. */
  display: string[][];
  /** Formulas by cell ("=SUM(B2:B9)"), for the cells that have one. */
  formulas: Record<string, string>;
}

/** Headless client for Formstr Sheets: private, encrypted spreadsheets on Nostr + Blossom. */
export class SheetsSDK {
  private readonly ctx: SheetsCtx;
  private readonly ownsRuntime: boolean;

  constructor(options: SheetsSDKOptions = {}) {
    const runtime = options.runtime ?? new SimplePoolRuntime();
    this.ownsRuntime = options.runtime === undefined;
    this.ctx = {
      getSigner: async () => {
        if (!options.signer) throw new SignerRequiredError("This operation");
        return options.signer;
      },
      hasSigner: !!options.signer,
      runtime,
      relays: [...new Set(options.relays ?? DEFAULT_RELAYS)],
      servers: options.servers,
      fetch: options.fetch ?? ((...args) => fetch(...args)),
      reuse: new Map(),
      writers: new Map(),
    };
  }

  get relays(): readonly string[] {
    return this.ctx.relays;
  }

  dispose(): void {
    if (this.ownsRuntime) this.ctx.runtime.dispose?.();
  }

  // ── Library ───────────────────────────────────────────

  /** Every sheet the signer owns or was given, newest first. */
  listSheets(): Promise<LibraryEntry[]> {
    return listEntries(this.ctx);
  }

  /** The library entry for a reference. Share links work without a signer; anything else is looked up in the library. */
  async resolve(ref: SheetRef): Promise<LibraryEntry> {
    if (typeof ref !== "string") return ref;
    if (ref.includes("#nkeys=")) return entryFromShareLink(ref);
    const wanted = ref.trim();
    const entries = await this.listSheets();
    const coordinate = parseCoordinate(wanted);
    const found = entries.find((entry) => entry.coordinate === wanted || entry.id === wanted || (coordinate && entry.id === coordinate.id && entry.editPubkey === coordinate.pubkey));
    if (!found) throw new SheetNotFoundError(wanted);
    return found;
  }

  // ── Reading ───────────────────────────────────────────

  /** Downloads and decrypts a whole sheet. */
  async open(ref: SheetRef, options?: OpenOptions): Promise<OpenedSheet> {
    const opened = await openSheet(this.ctx, await this.resolve(ref), options);
    // A link does not carry the title; the sheet does.
    if (opened.entry.source === "link") opened.entry.title = opened.doc.title;
    return opened;
  }

  /** The tabs of a sheet and how much of each is used. */
  async tabs(ref: SheetRef): Promise<TabSummary[]> {
    const { doc } = await this.open(ref);
    return summarizeTabs(doc);
  }

  /** Reads a range ("A1:D20", "B:B", "3:3"); without one, everything used on the tab. */
  async read(ref: SheetRef, options: { tab?: string; range?: string } = {}): Promise<RangeRead> {
    const { doc } = await this.open(ref);
    return readRange(doc, options);
  }

  // ── Writing ───────────────────────────────────────────

  /**
   * Opens a sheet, lets `change` edit the document in memory, and saves it as a new version (formulas are
   * recalculated first). The building block for every other write.
   */
  async edit(ref: SheetRef, change: (doc: WorkbookDocument) => void | Promise<void>): Promise<LibraryEntry> {
    const opened = await this.open(ref, { limits: false });
    await change(opened.doc);
    return (await saveSheet(this.ctx, opened)).entry;
  }

  /** Sets cells by address: `{ B2: 42, C2: "=B2*2", D2: null }` (null clears). */
  setCells(ref: SheetRef, cells: Record<string, CellInput>, options: { tab?: string } = {}): Promise<LibraryEntry> {
    return this.edit(ref, (doc) => {
      const sheet = findTab(doc, options.tab);
      for (const [address, input] of Object.entries(cells)) {
        const { row, col } = parseCell(address);
        writeCell(sheet, row, col, input);
      }
    });
  }

  /** Writes a block of rows with its top-left corner at `start` (default A1). */
  writeRows(ref: SheetRef, rows: CellInput[][], options: { tab?: string; start?: string } = {}): Promise<LibraryEntry> {
    return this.edit(ref, (doc) => {
      const sheet = findTab(doc, options.tab);
      const origin = parseCell(options.start ?? "A1");
      rows.forEach((values, r) => values.forEach((value, c) => writeCell(sheet, origin.row + r, origin.col + c, value)));
    });
  }

  /** Adds rows below the last used row of a tab. */
  appendRows(ref: SheetRef, rows: CellInput[][], options: { tab?: string } = {}): Promise<LibraryEntry> {
    return this.edit(ref, (doc) => {
      const sheet = findTab(doc, options.tab);
      const first = usedExtent(sheet).lastRow + 1;
      rows.forEach((values, r) => values.forEach((value, c) => writeCell(sheet, first + r, c, value)));
    });
  }

  /** Adds a tab (optionally filled with rows). */
  addTab(ref: SheetRef, name: string, rows?: CellInput[][]): Promise<LibraryEntry> {
    return this.edit(ref, (doc) => {
      if (doc.sheets.some((sheet) => sheet.name.toLowerCase() === name.trim().toLowerCase())) throw new Error(`A tab named "${name}" already exists.`);
      doc.sheets.push(newTab(name.trim(), doc.sheets.length, rows));
    });
  }

  /** Renames the sheet itself. */
  rename(ref: SheetRef, title: string): Promise<LibraryEntry> {
    return this.edit(ref, (doc) => {
      doc.title = title.trim() || doc.title;
    });
  }

  /** Creates a sheet owned by the signer, optionally with tabs of rows (strings starting "=" are formulas). */
  create(input: { title: string; tabs?: { name: string; rows?: CellInput[][] }[]; color?: string }): Promise<LibraryEntry> {
    return createSheet(this.ctx, newWorkbook(input.title.trim() || "Untitled spreadsheet", input.tabs), { color: input.color });
  }

  /** Deletes a sheet the signer owns. */
  async delete(ref: SheetRef): Promise<void> {
    await deleteSheet(this.ctx, await this.resolve(ref));
  }

  // ── Sharing ───────────────────────────────────────────

  async share(ref: SheetRef, pubkey: string, role: "viewer" | "editor"): Promise<LibraryEntry> {
    return shareSheet(this.ctx, await this.resolve(ref), pubkey, role);
  }

  async revoke(ref: SheetRef, pubkey: string): Promise<LibraryEntry> {
    return revokeAccess(this.ctx, await this.resolve(ref), pubkey);
  }

  async link(ref: SheetRef, mode: "view" | "edit", origin?: string): Promise<string> {
    let entry = await this.resolve(ref);
    // On a collaborative sheet an edit link works once the owner lets links write; asking for one turns that on.
    if (mode === "edit" && entry.collab && !(entry.collab.mode === "link" && entry.collab.linkWriteKey)) entry = await setLinkEditing(this.ctx, entry, true);
    return shareLink(entry, mode, { origin, relays: this.ctx.relays });
  }

  /** Lets anyone with an edit link write to a collaborative sheet (a new edit link; earlier ones stop working), or stops it. */
  async setLinkEditing(ref: SheetRef, on: boolean): Promise<LibraryEntry> {
    return setLinkEditing(this.ctx, await this.resolve(ref), on);
  }
}

export function summarizeTabs(doc: WorkbookDocument): TabSummary[] {
  return [...doc.sheets]
    .sort((a, b) => a.order - b.order)
    .map((sheet) => {
      const { lastRow, lastCol } = usedExtent(sheet);
      return { id: sheet.id, name: sheet.name, rows: sheet.rowCount, cols: sheet.colCount, used: lastRow < 0 ? null : `A1:${cellName(lastRow, lastCol)}` };
    });
}

/** Reads a range of an in-memory workbook (see SheetsSDK.read). */
export function readRange(doc: WorkbookDocument, options: { tab?: string; range?: string } = {}): RangeRead {
  const sheet = findTab(doc, options.tab);
  const { lastRow, lastCol } = usedExtent(sheet);
  const area = options.range
    ? parseRange(options.range, { rows: Math.max(lastRow + 1, 1), cols: Math.max(lastCol + 1, 1) })
    : { r1: 0, c1: 0, r2: Math.max(lastRow, 0), c2: Math.max(lastCol, 0) };
  const values: CellPrimitive[][] = [];
  const display: string[][] = [];
  const formulas: Record<string, string> = {};
  for (let r = area.r1; r <= area.r2; r++) {
    const rowValues: CellPrimitive[] = [];
    const rowDisplay: string[] = [];
    for (let c = area.c1; c <= area.c2; c++) {
      const cell = sheet.cells[`${r}:${c}`];
      rowValues.push(valueOf(cell));
      rowDisplay.push(displayOf(cell));
      if (cell?.formula) formulas[cellName(r, c)] = `=${cell.formula.replace(/^=/, "")}`;
    }
    values.push(rowValues);
    display.push(rowDisplay);
  }
  return { tab: sheet.name, range: `${cellName(area.r1, area.c1)}:${cellName(area.r2, area.c2)}`, values, display, formulas };
}
