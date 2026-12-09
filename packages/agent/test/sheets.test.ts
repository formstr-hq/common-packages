import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ToolCtx } from "../src/tools/types";

const sheets = vi.hoisted(() => ({
  listSheets: vi.fn(),
  sheetTabs: vi.fn(),
  readSheet: vi.fn(),
  createSheet: vi.fn(),
  setCells: vi.fn(),
  writeRows: vi.fn(),
  appendRows: vi.fn(),
  addTab: vi.fn(),
  shareSheet: vi.fn(),
  revokeSheet: vi.fn(),
  sheetLink: vi.fn(),
  deleteSheet: vi.fn(),
}));

vi.mock("../src/services", () => ({ sheets }));

import { sheetsTools } from "../src/tools/sheets";

const ctx: ToolCtx = { allowWrites: true };
const run = (name: string, args: Record<string, unknown> = {}) => {
  const tool = sheetsTools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.handler(args, ctx);
};
const SHEET = `33460:${"a".repeat(64)}:abc`;
const summary = { coordinate: SHEET, title: "Budget", role: "owner", updatedAt: "2026-12-09T00:00:00.000Z", sharedWith: [] };

beforeEach(() => {
  for (const fn of Object.values(sheets)) fn.mockReset();
});

describe("sheets tools", () => {
  it("has 12 tools, 8 of them gated writes", () => {
    expect(sheetsTools).toHaveLength(12);
    expect(sheetsTools.filter((t) => t.write).map((t) => t.name).sort()).toEqual(
      ["add_sheet_tab", "append_sheet_rows", "delete_sheet", "get_sheet_link", "revoke_sheet_access", "share_sheet", "update_sheet_cells", "write_sheet_rows"],
    );
  });

  it("read_sheet renders a grid with row numbers and lists formulas", async () => {
    sheets.readSheet.mockResolvedValue({
      tab: "Costs",
      range: "B2:C3",
      values: [["Rent", 1200], ["Total", 1200]],
      display: [["Rent", "$1,200.00"], ["Total", "$1,200.00"]],
      formulas: { C3: "=SUM(C2)" },
    });
    const result = await run("read_sheet", { sheet: SHEET, range: "B2:C3" });
    expect(result.ok).toBe(true);
    expect(result.text).toContain("| # | B | C |");
    expect(result.text).toContain("| 2 | Rent | $1,200.00 |");
    expect(result.text).toContain("- C3: `=SUM(C2)`");
  });

  it("read_sheet refuses huge reads instead of flooding the context", async () => {
    sheets.readSheet.mockResolvedValue({ tab: "S", range: "A1:Z100", values: Array.from({ length: 100 }, () => Array(26).fill(1)), display: [], formulas: {} });
    const result = await run("read_sheet", { sheet: SHEET });
    expect(result).toMatchObject({ ok: false, errorCode: "TOO_LARGE" });
  });

  it("writes do nothing without confirm:true", async () => {
    const result = await run("update_sheet_cells", { sheet: SHEET, cells: { A1: 1 } });
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/^Confirmation required/);
    expect(sheets.setCells).not.toHaveBeenCalled();
  });

  it("update_sheet_cells passes cells and tab through once confirmed", async () => {
    sheets.setCells.mockResolvedValue(summary);
    const result = await run("update_sheet_cells", { sheet: SHEET, tab: "Costs", cells: { B2: 5, C2: "=B2*2" }, confirm: true });
    expect(result.ok).toBe(true);
    expect(sheets.setCells).toHaveBeenCalledWith(SHEET, { B2: 5, C2: "=B2*2" }, "Costs");
  });

  it("share_sheet takes an npub and rejects junk before asking for confirmation", async () => {
    expect(await run("share_sheet", { sheet: SHEET, pubkey: "bob", role: "viewer", confirm: true })).toMatchObject({ ok: false, errorCode: "BAD_INPUT" });
    sheets.shareSheet.mockResolvedValue(summary);
    const npub = "npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6";
    await run("share_sheet", { sheet: SHEET, pubkey: npub, role: "editor", confirm: true });
    expect(sheets.shareSheet).toHaveBeenCalledWith(SHEET, "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d", "editor");
  });
});
