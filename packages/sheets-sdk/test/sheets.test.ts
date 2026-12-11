import { describe, expect, it } from "vitest";

import { ReadOnlySheetError, SheetsSDK, SignerRequiredError } from "../src";
import { FakeRuntime, fakeBlossom, fakeSigner } from "./helpers";

function setup() {
  const runtime = new FakeRuntime();
  const blossom = fakeBlossom();
  const sdk = (signer = fakeSigner()) => ({ signer, sdk: new SheetsSDK({ signer, runtime, servers: [blossom.origin], fetch: blossom.fetch }) });
  return { runtime, blossom, sdk };
}

describe("SheetsSDK", () => {
  it("creates a sheet, lists it and reads it back with formulas calculated", async () => {
    const { sdk } = setup();
    const { sdk: alice } = sdk();
    const entry = await alice.create({
      title: "Budget",
      tabs: [{ name: "Costs", rows: [["Item", "Cost"], ["Rent", 1200], ["Food", "300"], ["Total", "=SUM(B2:B3)"]] }],
    });
    expect(entry.role).toBe("owner");
    expect(entry.coordinate).toBe(`33460:${entry.editPubkey}:${entry.id}`);

    const listed = await alice.listSheets();
    expect(listed.map((item) => item.title)).toEqual(["Budget"]);

    const read = await alice.read(entry.coordinate);
    expect(read.tab).toBe("Costs");
    expect(read.range).toBe("A1:B4");
    expect(read.values).toEqual([["Item", "Cost"], ["Rent", 1200], ["Food", 300], ["Total", 1500]]);
    expect(read.formulas).toEqual({ B4: "=SUM(B2:B3)" });
  });

  it("edits cells, appends rows and adds tabs; formulas follow, across tabs too", async () => {
    const { sdk } = setup();
    const { sdk: alice } = sdk();
    const entry = await alice.create({ title: "Sales", tabs: [{ name: "Q1", rows: [["Month", "Units"], ["Jan", 10]] }] });

    await alice.appendRows(entry.coordinate, [["Feb", 20], ["Mar", 30]]);
    await alice.addTab(entry.coordinate, "Summary", [["Total", "=SUM(Q1!B2:B4)"], ["Average", "=AVERAGE(Q1!B:B)"]]);
    expect((await alice.read(entry.coordinate, { tab: "summary" })).values).toEqual([["Total", 60], ["Average", 20]]);

    await alice.setCells(entry.coordinate, { B2: 100, C1: "Note", C2: null }, { tab: "Q1" });
    const summary = await alice.read(entry.coordinate, { tab: "Summary", range: "B1:B2" });
    expect(summary.values).toEqual([[150], [50]]);

    const tabs = await alice.tabs(entry.coordinate);
    expect(tabs.map((tab) => [tab.name, tab.used])).toEqual([["Q1", "A1:C4"], ["Summary", "A1:B2"]]);
  });

  it("stores errors the way the app does", async () => {
    const { sdk } = setup();
    const { sdk: alice } = sdk();
    const entry = await alice.create({ title: "Errors", tabs: [{ name: "S", rows: [[1, 0, "=A1/B1"]] }] });
    const opened = await alice.open(entry.coordinate);
    expect(opened.doc.sheets[0].cells["0:2"]).toMatchObject({ formula: "A1/B1", value: "#DIV/0!", type: "error" });
    expect((await alice.read(entry.coordinate)).display[0][2]).toBe("#DIV/0!");
  });

  it("re-uploads only the chunks that changed", async () => {
    const { sdk, blossom } = setup();
    const { sdk: alice } = sdk();
    const rows = Array.from({ length: 50 }, (_, i) => [`row ${i}`, i]);
    const entry = await alice.create({ title: "Two tabs", tabs: [{ name: "A", rows }, { name: "B", rows }] });
    const before = blossom.uploads.length;
    await alice.setCells(entry.coordinate, { A1: "changed" }, { tab: "B" });
    expect(blossom.uploads.length - before).toBe(1);
  });

  it("shares with an editor, who finds the sheet in their library and can change it", async () => {
    const { sdk } = setup();
    const { sdk: alice } = sdk();
    const { sdk: bob, signer: bobSigner } = sdk();
    const entry = await alice.create({ title: "Shared", tabs: [{ name: "S", rows: [["a"]] }] });

    const updated = await alice.share(entry.coordinate, bobSigner.pubkey, "editor");
    expect(updated.sharedWith.map((person) => [person.pubkey, person.role])).toEqual([[bobSigner.pubkey, "editor"]]);
    expect((await alice.listSheets())[0].sharedWith).toHaveLength(1);

    const bobs = await bob.listSheets();
    expect(bobs).toHaveLength(1);
    expect(bobs[0]).toMatchObject({ title: "Shared", role: "editor", source: "grant" });
    await bob.setCells(bobs[0].coordinate, { A2: "from bob" });
    expect((await alice.read(entry.coordinate)).values).toEqual([["a"], ["from bob"]]);

    await alice.revoke(entry.coordinate, bobSigner.pubkey);
    expect(await bob.listSheets()).toEqual([]);
  });

  it("opens view and edit links without a signer; a view link is read-only", async () => {
    const { sdk, runtime, blossom } = setup();
    const { sdk: alice } = sdk();
    const entry = await alice.create({ title: "Linked", tabs: [{ name: "S", rows: [["x", 1]] }] });
    const viewLink = await alice.link(entry.coordinate, "view");
    const editLink = await alice.link(entry.coordinate, "edit");
    expect(viewLink.startsWith("https://sheets.formstr.app/s/naddr1")).toBe(true);
    expect(viewLink).toContain("#nkeys=nkeys1");

    const anonymous = new SheetsSDK({ runtime, fetch: blossom.fetch });
    const opened = await anonymous.open(viewLink);
    expect(opened.entry).toMatchObject({ title: "Linked", role: "viewer" });
    await expect(anonymous.setCells(viewLink, { A1: "no" })).rejects.toBeInstanceOf(ReadOnlySheetError);
    await expect(anonymous.listSheets()).rejects.toBeInstanceOf(SignerRequiredError);

    // An edit link saves to the servers the sheet already lives on.
    await anonymous.setCells(editLink, { A2: "via link" });
    expect((await alice.read(entry.coordinate)).values).toEqual([["x", 1], ["via link", null]]);
  });

  it("deletes a sheet from the library", async () => {
    const { sdk, runtime } = setup();
    const { sdk: alice } = sdk();
    const entry = await alice.create({ title: "Gone soon" });
    await alice.delete(entry.coordinate);
    expect(await alice.listSheets()).toEqual([]);
    expect(runtime.published.some((event) => event.kind === 5 && event.tags.some((tag) => tag[0] === "a" && tag[1] === entry.coordinate))).toBe(true);
  });
});
