import { z } from "zod";

import { ok, fail, table } from "../result";
import { requireConfirm } from "../safety";
import { sheets } from "../services";

import { normalizePubkey } from "./pubkey";
import type { ToolDef } from "./types";

/** A cell to write: a number, text, a boolean, a formula ("=SUM(B2:B9)"), or null to clear it. */
const cellInput = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const rowsInput = z.array(z.array(cellInput)).describe('rows of cells, top to bottom; strings starting with "=" are formulas');
const sheetRef = z.string().describe("sheet coordinate (33460:<pubkey>:<id>) from list_sheets, or a sheets.formstr.app share link");
const tabRef = z.string().optional().describe("tab name; defaults to the sheet's first/active tab");

/** Above this many cells a read is cut short; the agent should ask for a narrower range. */
const MAX_READ_CELLS = 2000;

/** Escapes a value for one cell of a markdown table. */
const md = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");

function grid(display: string[][], firstRow: number, firstCol: number): string {
  const name = (col: number) => {
    let out = "";
    for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
    return out;
  };
  const width = display[0]?.length ?? 0;
  const header = `| # | ${Array.from({ length: width }, (_, c) => name(firstCol + c)).join(" | ")} |`;
  const rule = `| --- | ${Array.from({ length: width }, () => "---").join(" | ")} |`;
  const body = display.map((row, r) => `| ${firstRow + r + 1} | ${row.map(md).join(" | ")} |`);
  return [header, rule, ...body].join("\n");
}

/** "B7" → [6, 1] (zero-based row and column). */
function corner(address: string): [number, number] {
  const match = /^([A-Z]+)(\d+)$/.exec(address);
  if (!match) return [0, 0];
  let col = 0;
  for (const ch of match[1]) col = col * 26 + (ch.charCodeAt(0) - 64);
  return [Number(match[2]) - 1, col - 1];
}

export const sheetsTools: ToolDef[] = buildSheetsTools();

function buildSheetsTools(): ToolDef[] {
  const tools: ToolDef[] = [];
  let write = false;
  const server = {
    registerTool(name: string, config: Pick<ToolDef, "description" | "inputSchema">, handler: ToolDef["handler"]) {
      tools.push({ name, ...config, handler, ...(write ? { write: true } : {}) });
    },
  };

  // ── Read ──────────────────────────────────────────────
  server.registerTool(
    "list_sheets",
    {
      description:
        "List your Formstr Sheets spreadsheets — the ones you own and the ones shared with you — newest " +
        "first, with each sheet's coordinate and your role (owner, editor or viewer).",
      inputSchema: {},
    },
    async () => {
      const list = await sheets.listSheets();
      return ok(
        list.length
          ? `${list.length} sheet(s):\n\n${table(
              list.map((s) => ({ sheet: s.coordinate, title: s.title, role: s.role, updated: s.updatedAt, shared: s.sharedWith.length })),
              ["sheet", "title", "role", "updated", "shared"],
            )}`
          : "You have no sheets yet. Create one with `create_sheet`.",
        { sheets: list },
      );
    },
  );

  server.registerTool(
    "get_sheet",
    {
      description: "List a sheet's tabs and the used range of each (e.g. A1:F40). Read this before `read_sheet` on an unfamiliar sheet.",
      inputSchema: { sheet: sheetRef },
    },
    async ({ sheet }: { sheet: string }) => {
      const { title, tabs } = await sheets.sheetTabs(sheet);
      return ok(
        `"${title}" has ${tabs.length} tab(s):\n\n${table(
          tabs.map((t) => ({ tab: t.name, used: t.used ?? "(empty)" })),
          ["tab", "used"],
        )}`,
        { title, tabs },
      );
    },
  );

  server.registerTool(
    "read_sheet",
    {
      description:
        "Read cells from a sheet as a table of what each cell shows. `range` is A1 notation (\"A1:D20\", " +
        "\"B:B\", \"3:3\"); omit it for everything used on the tab. Structured output also carries raw values " +
        `and each formula. At most ${MAX_READ_CELLS} cells per call — read big tabs in slices.`,
      inputSchema: { sheet: sheetRef, tab: tabRef, range: z.string().optional() },
    },
    async ({ sheet, tab, range }: { sheet: string; tab?: string; range?: string }) => {
      const read = await sheets.readSheet(sheet, tab, range);
      const cells = read.values.length * (read.values[0]?.length ?? 0);
      if (cells > MAX_READ_CELLS) {
        return fail(`${read.tab}!${read.range} is ${cells} cells; read at most ${MAX_READ_CELLS} at a time (pass a narrower \`range\`).`, "TOO_LARGE");
      }
      const [row, col] = corner(read.range.split(":")[0]);
      const formulas = Object.entries(read.formulas);
      return ok(
        `${read.tab}!${read.range}\n\n${grid(read.display, row, col)}` +
          (formulas.length ? `\n\nFormulas:\n${formulas.map(([at, f]) => `- ${at}: \`${f}\``).join("\n")}` : ""),
        read,
      );
    },
  );

  // ── Constructive ──────────────────────────────────────
  server.registerTool(
    "create_sheet",
    {
      description:
        "Create a private, encrypted spreadsheet in your Formstr Sheets library. Optionally fill tabs with " +
        "rows (the first row is usually headers). Strings starting with \"=\" are formulas and are calculated. " +
        "Needs a Blossom storage server on your profile (set one in sheets.formstr.app → Storage servers).",
      inputSchema: {
        title: z.string(),
        tabs: z.array(z.object({ name: z.string(), rows: rowsInput.optional() })).optional().describe("tabs to create; defaults to one empty \"Sheet 1\""),
      },
    },
    async ({ title, tabs }: { title: string; tabs?: { name: string; rows?: (string | number | boolean | null)[][] }[] }) => {
      const created = await sheets.createSheet(title, tabs);
      return ok(`Created sheet "${created.title}" (${created.coordinate}).`, { sheet: created, coordinate: created.coordinate });
    },
  );

  // ── Gated (state-changing) ────────────────────────────
  write = true;

  server.registerTool(
    "update_sheet_cells",
    {
      description:
        "Set cells by address, e.g. {\"B2\": 42, \"C2\": \"=B2*1.2\", \"D2\": null} (null clears a cell). Formulas " +
        "across the sheet are recalculated and a new version is saved. Requires confirm:true.",
      inputSchema: {
        sheet: sheetRef,
        tab: tabRef,
        cells: z.record(cellInput).describe("A1 address → value"),
        confirm: z.boolean().optional(),
      },
    },
    async (args: { sheet: string; tab?: string; cells: Record<string, string | number | boolean | null>; confirm?: boolean }) => {
      const blocked = requireConfirm("update_sheet_cells", args, `changes ${Object.keys(args.cells).length} cell(s) in ${args.sheet}`);
      if (blocked) return blocked;
      if (Object.keys(args.cells).length === 0) return fail("Pass at least one cell to set.", "BAD_INPUT");
      const updated = await sheets.setCells(args.sheet, args.cells, args.tab);
      return ok(`Updated ${Object.keys(args.cells).length} cell(s) in "${updated.title}".`, { sheet: updated });
    },
  );

  server.registerTool(
    "write_sheet_rows",
    {
      description: "Write a block of rows with its top-left corner at `start` (default A1), overwriting what is there. Requires confirm:true.",
      inputSchema: { sheet: sheetRef, tab: tabRef, start: z.string().optional().describe("top-left cell, e.g. A1"), rows: rowsInput, confirm: z.boolean().optional() },
    },
    async (args: { sheet: string; tab?: string; start?: string; rows: (string | number | boolean | null)[][]; confirm?: boolean }) => {
      const blocked = requireConfirm("write_sheet_rows", args, `overwrites ${args.rows.length} row(s) in ${args.sheet}`);
      if (blocked) return blocked;
      const updated = await sheets.writeRows(args.sheet, args.rows, args.tab, args.start);
      return ok(`Wrote ${args.rows.length} row(s) to "${updated.title}".`, { sheet: updated });
    },
  );

  server.registerTool(
    "append_sheet_rows",
    {
      description: "Add rows below the last used row of a tab (e.g. log entries, new records). Requires confirm:true.",
      inputSchema: { sheet: sheetRef, tab: tabRef, rows: rowsInput, confirm: z.boolean().optional() },
    },
    async (args: { sheet: string; tab?: string; rows: (string | number | boolean | null)[][]; confirm?: boolean }) => {
      const blocked = requireConfirm("append_sheet_rows", args, `appends ${args.rows.length} row(s) to ${args.sheet}`);
      if (blocked) return blocked;
      const updated = await sheets.appendRows(args.sheet, args.rows, args.tab);
      return ok(`Appended ${args.rows.length} row(s) to "${updated.title}".`, { sheet: updated });
    },
  );

  server.registerTool(
    "add_sheet_tab",
    {
      description: "Add a tab to a sheet, optionally filled with rows. Requires confirm:true.",
      inputSchema: { sheet: sheetRef, name: z.string(), rows: rowsInput.optional(), confirm: z.boolean().optional() },
    },
    async (args: { sheet: string; name: string; rows?: (string | number | boolean | null)[][]; confirm?: boolean }) => {
      const blocked = requireConfirm("add_sheet_tab", args, `adds tab "${args.name}" to ${args.sheet}`);
      if (blocked) return blocked;
      const updated = await sheets.addTab(args.sheet, args.name, args.rows);
      return ok(`Added tab "${args.name}" to "${updated.title}".`, { sheet: updated });
    },
  );

  server.registerTool(
    "share_sheet",
    {
      description:
        "Give someone access to a sheet you own: `viewer` can read it, `editor` can also change it. They find it " +
        "in their own library. Editors write alongside you: everyone's edits are kept and merged cell by cell. " +
        "Requires confirm:true.",
      inputSchema: { sheet: sheetRef, pubkey: z.string().describe("npub or hex pubkey"), role: z.enum(["viewer", "editor"]), confirm: z.boolean().optional() },
    },
    async (args: { sheet: string; pubkey: string; role: "viewer" | "editor"; confirm?: boolean }) => {
      const pubkey = normalizePubkey(args.pubkey);
      if (!pubkey) return fail(`"${args.pubkey}" is not an npub or hex pubkey.`, "BAD_INPUT");
      const blocked = requireConfirm("share_sheet", args, `gives ${args.pubkey} ${args.role} access to ${args.sheet}`);
      if (blocked) return blocked;
      const updated = await sheets.shareSheet(args.sheet, pubkey, args.role);
      return ok(`Shared "${updated.title}" with ${args.pubkey} as ${args.role}.`, { sheet: updated });
    },
  );

  server.registerTool(
    "revoke_sheet_access",
    {
      description:
        "Remove someone's access to a sheet you own. The sheet moves to new keys: they keep what they already saw " +
        "but can read and change nothing after, and earlier links stop working (people who keep access get the new " +
        "keys). Older single-writer sheets only stop future access through the grant. Requires confirm:true.",
      inputSchema: { sheet: sheetRef, pubkey: z.string().describe("npub or hex pubkey"), confirm: z.boolean().optional() },
    },
    async (args: { sheet: string; pubkey: string; confirm?: boolean }) => {
      const pubkey = normalizePubkey(args.pubkey);
      if (!pubkey) return fail(`"${args.pubkey}" is not an npub or hex pubkey.`, "BAD_INPUT");
      const blocked = requireConfirm("revoke_sheet_access", args, `revokes ${args.pubkey}'s access to ${args.sheet}`);
      if (blocked) return blocked;
      const updated = await sheets.revokeSheet(args.sheet, pubkey);
      return ok(`Revoked ${args.pubkey}'s access to "${updated.title}".`, { sheet: updated });
    },
  );

  server.registerTool(
    "get_sheet_link",
    {
      description:
        "Make a sheets.formstr.app link to a sheet. The link carries the sheet's keys: anyone holding a `view` link " +
        "can read it, anyone holding an `edit` link can change it. The first edit link turns on editing by link. " +
        "Removing anyone's access later moves the sheet to new keys, " +
        "which ends every earlier link. Requires confirm:true.",
      inputSchema: { sheet: sheetRef, mode: z.enum(["view", "edit"]), confirm: z.boolean().optional() },
    },
    async (args: { sheet: string; mode: "view" | "edit"; confirm?: boolean }) => {
      const blocked = requireConfirm("get_sheet_link", args, `creates a ${args.mode} link to ${args.sheet} that anyone holding it can use`);
      if (blocked) return blocked;
      const link = await sheets.sheetLink(args.sheet, args.mode);
      return ok(`${args.mode === "edit" ? "Edit" : "View"} link: ${link}`, { link });
    },
  );

  server.registerTool(
    "delete_sheet",
    {
      description: "Delete a sheet you own from your library and ask relays to drop it. People it was shared with may keep copies. Requires confirm:true.",
      inputSchema: { sheet: sheetRef, confirm: z.boolean().optional() },
    },
    async (args: { sheet: string; confirm?: boolean }) => {
      const blocked = requireConfirm("delete_sheet", args, `deletes sheet ${args.sheet}`);
      if (blocked) return blocked;
      await sheets.deleteSheet(args.sheet);
      return ok(`Deleted ${args.sheet}.`);
    },
  );

  return tools;
}
