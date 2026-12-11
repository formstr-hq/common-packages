import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { decodeSheetEvent, recalculate } from "../src";

// A sheet written by the Formstr Sheets app itself (its buildSheetEvent, the budget template), with its blobs.
const fixture = JSON.parse(readFileSync(new URL("./fixtures/app-sheet.json", import.meta.url), "utf8")) as {
  event: { content: string };
  viewKey: string;
  blobs: Record<string, string>;
  expected: { name: string; cells: Record<string, { value: unknown; formula: string | null }> }[];
};

const fetchBlob = (async (input: RequestInfo | URL) => {
  const blob = fixture.blobs[new URL(String(input)).pathname.slice(1)];
  return blob ? new Response(Buffer.from(blob, "base64") as unknown as BodyInit) : new Response("", { status: 404 });
}) as typeof fetch;

describe("interop with the app", () => {
  it("reads a sheet the app wrote", async () => {
    const { doc, root } = await decodeSheetEvent(fixture.event, fixture.viewKey, { env: { fetch: fetchBlob } });
    expect(root?.schema).toBe("formstr.sheets.root");
    expect(doc.sheets.map((sheet) => sheet.name)).toEqual(fixture.expected.map((tab) => tab.name));
    fixture.expected.forEach((tab, i) => {
      for (const [key, cell] of Object.entries(tab.cells)) {
        expect(doc.sheets[i].cells[key]?.value ?? null, `${tab.name} ${key}`).toEqual(cell.value);
        expect(doc.sheets[i].cells[key]?.formula ?? null, `${tab.name} ${key}`).toEqual(cell.formula);
      }
    });
  });

  it("recalculates the app's formulas to the values the app computed", async () => {
    const { doc } = await decodeSheetEvent(fixture.event, fixture.viewKey, { env: { fetch: fetchBlob } });
    for (const sheet of doc.sheets) for (const cell of Object.values(sheet.cells)) if (cell.formula) cell.value = null;
    recalculate(doc);
    fixture.expected.forEach((tab, i) => {
      for (const [key, cell] of Object.entries(tab.cells)) {
        if (!cell.formula) continue;
        const got = doc.sheets[i].cells[key]?.value;
        if (typeof cell.value === "number") expect(got as number, `${tab.name} ${key} ${cell.formula}`).toBeCloseTo(cell.value, 9);
        else expect(got, `${tab.name} ${key} ${cell.formula}`).toEqual(cell.value);
      }
    });
  });
});
