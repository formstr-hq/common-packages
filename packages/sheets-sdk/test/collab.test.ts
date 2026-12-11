import { describe, expect, it } from "vitest";

import { AccessRemovedError, ReadOnlySheetError, SheetsSDK, saveSheet } from "../src";
import { KIND_SHEET } from "../src/constants";
import { FakeRuntime, fakeBlossom, fakeSigner } from "./helpers";

function setup() {
  const runtime = new FakeRuntime();
  const blossom = fakeBlossom();
  const sdk = (signer: ReturnType<typeof fakeSigner> | null = fakeSigner()) =>
    new SheetsSDK({ ...(signer ? { signer } : {}), runtime, servers: [blossom.origin], fetch: blossom.fetch });
  return { runtime, sdk };
}

/** The sheet's versions on the relay: one per writer. */
const versionsOf = (runtime: FakeRuntime, coordinate: string) =>
  runtime.querySync([], { kinds: [KIND_SHEET], "#a": [coordinate] }).then((events) => new Set(events.map((event) => event.pubkey)));

describe("collaborative sheets", () => {
  it("are what create makes, and keep the keys an owner needs to share them", async () => {
    const { sdk } = setup();
    const alice = sdk();
    const entry = await alice.create({ title: "Plan", tabs: [{ name: "Main", rows: [["a"]] }] });
    expect(entry.collab).toEqual({ epoch: 1, viewKeys: { "1": entry.viewKey } });
    // The library entry is saved with them (an entry without them would turn the sheet single-writer in the app).
    expect((await alice.listSheets())[0].collab).toEqual(entry.collab);
  });

  it("an invited editor finds the sheet, writes their own version, and both people's edits are kept", async () => {
    const { runtime, sdk } = setup();
    const bobSigner = fakeSigner();
    const alice = sdk();
    const bob = sdk(bobSigner);
    const entry = await alice.create({ title: "Shared", tabs: [{ name: "Main", rows: [["Item", "Qty"], ["Apples", 1]] }] });
    await alice.share(entry.coordinate, bobSigner.pubkey, "editor");

    const invited = (await bob.listSheets()).find((item) => item.id === entry.id);
    expect(invited).toMatchObject({ role: "editor", source: "grant", editPubkey: entry.editPubkey });
    expect(invited?.editKey).toBeUndefined(); // the anchor key stays with the owner

    // Both open the same state, then both save: neither save replaces the other.
    const mine = await alice.open(entry.coordinate);
    const theirs = await bob.open(invited!);
    mine.doc.sheets[0].cells["1:1"] = { value: 5 };
    theirs.doc.sheets[0].cells["2:0"] = { value: "Pears" };
    theirs.doc.sheets[0].rowCount = Math.max(theirs.doc.sheets[0].rowCount, 3);
    await saveSheet((alice as unknown as { ctx: never }).ctx, mine);
    await saveSheet((bob as unknown as { ctx: never }).ctx, theirs);

    const read = await alice.read(entry.coordinate);
    expect(read.values).toEqual([["Item", "Qty"], ["Apples", 5], ["Pears", null]]);
    expect((await bob.read(invited!)).values).toEqual(read.values);
    expect((await versionsOf(runtime, entry.coordinate)).size).toBe(2);
  });

  it("an editor keeps one version across runs: their author key comes back from their own version", async () => {
    const { runtime, sdk } = setup();
    const bobSigner = fakeSigner();
    const alice = sdk();
    const entry = await alice.create({ title: "Log", tabs: [{ name: "Main" }] });
    await alice.share(entry.coordinate, bobSigner.pubkey, "editor");

    const first = sdk(bobSigner);
    const invited = (await first.listSheets()).find((item) => item.id === entry.id)!;
    await first.setCells(invited, { A1: "one" });
    // A new instance (another run, another machine) with the same account.
    const second = sdk(bobSigner);
    await second.setCells(invited, { A2: "two" });

    expect((await versionsOf(runtime, entry.coordinate)).size).toBe(2); // the owner's and Bob's, not three
    expect((await alice.read(entry.coordinate)).values).toEqual([["one"], ["two"]]);
  });

  it("clearing a cell wins over the older value in another version", async () => {
    const { sdk } = setup();
    const bobSigner = fakeSigner();
    const alice = sdk();
    const bob = sdk(bobSigner);
    const entry = await alice.create({ title: "T", tabs: [{ name: "Main", rows: [["keep", "clear me"]] }] });
    await alice.share(entry.coordinate, bobSigner.pubkey, "editor");
    const invited = (await bob.listSheets()).find((item) => item.id === entry.id)!;
    await bob.setCells(invited, { A2: "bob" }); // Bob's version now holds "clear me" too
    await alice.setCells(entry.coordinate, { B1: null });
    expect((await alice.read(entry.coordinate)).values).toEqual([["keep"], ["bob"]]);
    expect((await bob.read(invited)).values).toEqual([["keep"], ["bob"]]);
  });

  it("two people appending at once both keep their row", async () => {
    const { sdk } = setup();
    const bobSigner = fakeSigner();
    const alice = sdk();
    const bob = sdk(bobSigner);
    const entry = await alice.create({ title: "Orders", tabs: [{ name: "Main", rows: [["Order"], ["#1"]] }] });
    await alice.share(entry.coordinate, bobSigner.pubkey, "editor");
    const invited = (await bob.listSheets()).find((item) => item.id === entry.id)!;

    const mine = await alice.open(entry.coordinate, { limits: false });
    const theirs = await bob.open(invited, { limits: false });
    // Past every row that has an id: both write "the next row", which must not be the same row.
    const past = (doc: typeof mine.doc) => doc.sheets[0].rowCount;
    mine.doc.sheets[0].cells[`${past(mine.doc)}:0`] = { value: "#2 alice" };
    mine.doc.sheets[0].rowCount += 1;
    theirs.doc.sheets[0].cells[`${past(theirs.doc)}:0`] = { value: "#2 bob" };
    theirs.doc.sheets[0].rowCount += 1;
    await saveSheet((alice as unknown as { ctx: never }).ctx, mine);
    await saveSheet((bob as unknown as { ctx: never }).ctx, theirs);

    const column = (await alice.read(entry.coordinate)).values.map((row) => row[0]).filter((value) => value !== null);
    expect(column.slice(0, 2)).toEqual(["Order", "#1"]);
    expect(column.slice(2).sort()).toEqual(["#2 alice", "#2 bob"]);
  });

  it("removing someone moves the sheet to new keys: they lose it, the rest keep working", async () => {
    const { sdk } = setup();
    const bobSigner = fakeSigner();
    const carolSigner = fakeSigner();
    const alice = sdk();
    const bob = sdk(bobSigner);
    const carol = sdk(carolSigner);
    const entry = await alice.create({ title: "Team", tabs: [{ name: "Main", rows: [["start"]] }] });
    await alice.share(entry.coordinate, bobSigner.pubkey, "editor");
    await alice.share(entry.coordinate, carolSigner.pubkey, "editor");
    const bobEntry = (await bob.listSheets()).find((item) => item.id === entry.id)!;
    await bob.setCells(bobEntry, { A2: "from bob" });

    const after = await alice.revoke(entry.coordinate, bobSigner.pubkey);
    expect(after.collab?.epoch).toBe(2);
    expect(after.viewKey).not.toBe(entry.viewKey);

    // Bob: the sheet leaves his library; the entry he kept no longer opens or saves.
    expect((await bob.listSheets()).some((item) => item.id === entry.id)).toBe(false);
    await expect(bob.read(bobEntry)).rejects.toBeInstanceOf(AccessRemovedError);

    // Carol got the new key, and sees Bob's edit from before he was removed.
    const carolEntry = (await carol.listSheets()).find((item) => item.id === entry.id)!;
    expect(carolEntry.collab?.epoch).toBe(2);
    await carol.setCells(carolEntry, { A3: "from carol" });
    expect((await alice.read(after)).values).toEqual([["start"], ["from bob"], ["from carol"]]);
  });

  it("an edit link lets someone write without an account; a view link does not", async () => {
    const { sdk } = setup();
    const alice = sdk();
    const entry = await alice.create({ title: "Open", tabs: [{ name: "Main", rows: [["x"]] }] });

    const viewLink = await alice.link(entry.coordinate, "view");
    const anonymous = sdk(null);
    expect((await anonymous.read(viewLink)).values).toEqual([["x"]]);
    await expect(anonymous.setCells(viewLink, { A2: "no" })).rejects.toBeInstanceOf(ReadOnlySheetError);

    const editLink = await alice.link(entry.coordinate, "edit");
    expect(editLink).not.toContain(entry.editKey);
    await anonymous.setCells(editLink, { A2: "by link" });
    expect((await alice.read(entry.coordinate)).values).toEqual([["x"], ["by link"]]);

    // A signed-in person with the link writes as the link too (the roster lets the link write, not them by name).
    await sdk(fakeSigner()).setCells(editLink, { A3: "signed in" });
    expect((await alice.read(entry.coordinate)).values).toEqual([["x"], ["by link"], ["signed in"]]);

    // The owner's next save keeps what came in by link; turning link editing off turns later link writes away.
    await alice.setCells(entry.coordinate, { A4: "owner" });
    await alice.setLinkEditing(entry.coordinate, false);
    await anonymous.setCells(editLink, { A5: "too late" });
    expect((await alice.read(entry.coordinate)).values).toEqual([["x"], ["by link"], ["signed in"], ["owner"]]);
  });
});

describe("what relays can see", () => {
  it("library entries don't name their sheet, and no event carries a client tag", async () => {
    const { runtime, sdk } = setup();
    const alice = sdk();
    const entry = await alice.create({ title: "Private", tabs: [{ name: "Main" }] });
    await alice.share(entry.coordinate, fakeSigner().pubkey, "editor");
    for (const event of runtime.published) {
      expect(event.tags.some((tag) => tag[0] === "client" || tag[0] === "encrypted" || tag[0] === "epoch")).toBe(false);
      if (event.kind === 33462) expect(JSON.stringify(event.tags)).not.toContain(entry.id);
    }
    expect((await alice.listSheets()).map((item) => item.coordinate)).toEqual([entry.coordinate]);
  });
});
