import { summarizeTabs, type CellInput, type LibraryEntry, type RangeRead, type TabSummary } from "@formstr/sheets-sdk";

import { getSheetsSdk } from "./sdk";

export interface SheetSummary {
  /** The sheet's address, `33460:<pubkey>:<id>`. Pass it back to every other sheets tool. */
  coordinate: string;
  title: string;
  role: "owner" | "editor" | "viewer";
  /** ISO time of the last change the library knows of. */
  updatedAt: string;
  sharedWith: { pubkey: string; role: "viewer" | "editor" }[];
}

export function summarizeSheet(entry: LibraryEntry): SheetSummary {
  return {
    coordinate: entry.coordinate,
    title: entry.title,
    role: entry.role,
    updatedAt: new Date(entry.updatedAt).toISOString(),
    sharedWith: entry.sharedWith.map(({ pubkey, role }) => ({ pubkey, role })),
  };
}

export async function listSheets(): Promise<SheetSummary[]> {
  return (await (await getSheetsSdk()).listSheets()).map(summarizeSheet);
}

export async function sheetTabs(sheet: string): Promise<{ title: string; tabs: TabSummary[] }> {
  const sdk = await getSheetsSdk();
  const opened = await sdk.open(sheet);
  return { title: opened.doc.title, tabs: summarizeTabs(opened.doc) };
}

export async function readSheet(sheet: string, tab?: string, range?: string): Promise<RangeRead> {
  return (await getSheetsSdk()).read(sheet, { tab, range });
}

export async function createSheet(title: string, tabs?: { name: string; rows?: CellInput[][] }[]): Promise<SheetSummary> {
  return summarizeSheet(await (await getSheetsSdk()).create({ title, tabs }));
}

export async function setCells(sheet: string, cells: Record<string, CellInput>, tab?: string): Promise<SheetSummary> {
  return summarizeSheet(await (await getSheetsSdk()).setCells(sheet, cells, { tab }));
}

export async function writeRows(sheet: string, rows: CellInput[][], tab?: string, start?: string): Promise<SheetSummary> {
  return summarizeSheet(await (await getSheetsSdk()).writeRows(sheet, rows, { tab, start }));
}

export async function appendRows(sheet: string, rows: CellInput[][], tab?: string): Promise<SheetSummary> {
  return summarizeSheet(await (await getSheetsSdk()).appendRows(sheet, rows, { tab }));
}

export async function addTab(sheet: string, name: string, rows?: CellInput[][]): Promise<SheetSummary> {
  return summarizeSheet(await (await getSheetsSdk()).addTab(sheet, name, rows));
}

export async function shareSheet(sheet: string, pubkey: string, role: "viewer" | "editor"): Promise<SheetSummary> {
  return summarizeSheet(await (await getSheetsSdk()).share(sheet, pubkey, role));
}

export async function revokeSheet(sheet: string, pubkey: string): Promise<SheetSummary> {
  return summarizeSheet(await (await getSheetsSdk()).revoke(sheet, pubkey));
}

export async function sheetLink(sheet: string, mode: "view" | "edit"): Promise<string> {
  return (await getSheetsSdk()).link(sheet, mode);
}

export async function deleteSheet(sheet: string): Promise<void> {
  await (await getSheetsSdk()).delete(sheet);
}
