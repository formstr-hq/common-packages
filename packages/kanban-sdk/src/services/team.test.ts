import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FakeRuntime, fakeSigner, makeCtx } from "../../test/helpers";
import { boardCoordinate } from "../codec/board";
import { encryptWithViewKey } from "../crypto/viewKey";
import { KANBAN_KINDS } from "../kinds";
import type { KanbanBoard } from "../types";
import { createPrivateCard, fetchPrivateCards, updatePrivateCard } from "./cards";
import { createComment, fetchComments } from "./comments";
import { fetchInvitations } from "./invitations";
import { changeTeam, createTeamBoard, openTeam, refreshTeam, renewTeamKey } from "./team";

type Ctx = ReturnType<typeof makeCtx>;
const pk = async (ctx: Ctx) => (await ctx.getSigner()).getPublicKey();

let now = 1_800_000_000_000;
const later = (seconds = 5) => vi.setSystemTime((now += seconds * 1000));
beforeEach(() => {
  now = 1_800_000_000_000;
  vi.useFakeTimers({ toFake: ["Date"], now });
});
afterEach(() => vi.useRealTimers());

/** Owner, two admins (priya, ravi) and two participants (sam, tom). */
async function fixture() {
  const runtime = new FakeRuntime();
  const user = () => makeCtx({ signer: fakeSigner(), runtime });
  const us = { owner: user(), priya: user(), ravi: user(), sam: user(), tom: user() };
  const first = await createTeamBoard(us.owner, {
    title: "Karm",
    columns: [{ id: "todo", name: "To do", order: 0 }],
  });
  later();
  const board = await changeTeam(us.owner, first, {
    add: [
      { pubkey: await pk(us.priya), role: "admin" },
      { pubkey: await pk(us.ravi), role: "admin" },
      { pubkey: await pk(us.sam), role: "participant" },
      { pubkey: await pk(us.tom), role: "participant" },
    ],
  });
  later();
  const open = async (ctx: Ctx) =>
    (await openTeam(ctx, boardCoordinate(board), board.team!.firstKey))!;
  return { runtime, user, ...us, board, open };
}
const titles = async (ctx: Ctx, board: KanbanBoard) =>
  (await fetchPrivateCards(ctx, board)).map((c) => c.title).sort();

describe("joining", () => {
  it("opens with the key in the invitation", async () => {
    const { sam, board } = await fixture();
    const [invitation] = await fetchInvitations(sam);
    const seen = await openTeam(sam, invitation.coordinate, invitation.viewKey);
    expect(seen).toMatchObject({ title: "Karm", admins: board.admins });
    expect(seen!.participants).toContain(await pk(sam));
  });

  it("lets someone who joins after a key change read old and new cards", async () => {
    const { user, owner, priya, sam, board, open } = await fixture();
    await createPrivateCard(owner, board, { title: "old", status: "todo" });
    later();
    await changeTeam(priya, board, { remove: [await pk(sam)] });
    later();
    await createPrivateCard(owner, await open(owner), { title: "new", status: "todo" });
    later();
    const nia = user();
    await changeTeam(priya, board, { add: [{ pubkey: await pk(nia), role: "participant" }] });
    const [invitation] = await fetchInvitations(nia);
    const seen = (await openTeam(nia, invitation.coordinate, invitation.viewKey))!;
    expect(await titles(nia, seen)).toEqual(["new", "old"]);
  });
});

describe("removing someone", () => {
  it("cuts them off at once, without the owner, and keeps their work", async () => {
    const { runtime, owner, priya, sam, tom, board, open } = await fixture();
    const card = await createPrivateCard(sam, board, { title: "sam's", status: "todo" });
    await createComment(sam, board, card.id, { content: "hello" });
    const other = await createPrivateCard(owner, board, { title: "owner's", status: "todo" });
    later();
    await updatePrivateCard(sam, board, other, { status: "done" });
    for (let i = 0; i < 20; i++) {
      await createPrivateCard(owner, board, { title: `c${i}`, status: "todo", rank: i });
    }
    later();
    runtime.published.length = 0;
    const next = await changeTeam(priya, board, { remove: [await pk(sam)] });
    expect(runtime.published.length).toBe(4); // the change, two cards, one comment

    later();
    await createPrivateCard(tom, await open(tom), { title: "secret", status: "todo" });
    const seen = await fetchPrivateCards(tom, await open(tom));
    expect(seen).toHaveLength(23);
    expect(seen.find((c) => c.title === "sam's")!.authorPubkey).toBe(await pk(sam));
    expect(seen.find((c) => c.title === "owner's")!.status).toBe("done");
    const [comment] = await fetchComments(tom, next, card.id);
    expect(comment).toMatchObject({ content: "hello", authorPubkey: await pk(sam) });

    // Sam, with the board as Sam last had it, and freshly opened.
    expect(await titles(sam, board)).not.toContain("secret");
    const reopened = await open(sam);
    expect(reopened.team!.hasCurrentKey).toBe(false);
    expect(await titles(sam, reopened)).not.toContain("secret");
  });

  it("hides a new title from them", async () => {
    const { priya, sam, tom, board, open } = await fixture();
    await changeTeam(priya, board, { remove: [await pk(sam)] });
    later();
    await changeTeam(priya, board, { title: "Secret name" });
    expect((await open(tom)).title).toBe("Secret name");
    expect((await open(sam)).title).toBe("Karm");
  });

  it("ignores what they write afterwards", async () => {
    const { sam, priya, tom, board, open } = await fixture();
    await changeTeam(priya, board, { remove: [await pk(sam)] });
    later();
    await createPrivateCard(sam, board, { title: "still here", status: "todo" });
    expect(await titles(tom, await open(tom))).toEqual([]);
  });

  it("asks for another key when two admins remove two people at once", async () => {
    const { owner, priya, ravi, sam, tom, board, open } = await fixture();
    // Both read the board before either change lands.
    const samGone = changeTeam(priya, board, { remove: [await pk(sam)] });
    const tomGone = changeTeam(ravi, board, { remove: [await pk(tom)] });
    await Promise.all([samGone, tomGone]);
    later();
    let seen = await open(owner);
    expect(seen.participants).toEqual([]);
    expect(seen.team!.needsKey).toBe(true);

    seen = await renewTeamKey(priya, seen);
    expect(seen.team!.needsKey).toBe(false);
    later();
    await createPrivateCard(owner, await open(owner), { title: "secret", status: "todo" });
    expect(await titles(ravi, await open(ravi))).toEqual(["secret"]);
    for (const gone of [sam, tom]) expect(await titles(gone, await open(gone))).toEqual([]);
  });
});

describe("who may change what", () => {
  it("lets an admin remove another admin; the earlier removal wins", async () => {
    const { priya, ravi, tom, board, open } = await fixture();
    await changeTeam(priya, board, { remove: [await pk(ravi)] });
    later();
    await expect(changeTeam(ravi, board, { remove: [await pk(priya)] })).rejects.toThrow();
    expect((await open(tom)).admins).toEqual([await pk(priya)]);
  });

  it("refuses removing the owner, admins made by admins, and participants' changes", async () => {
    const { owner, priya, sam, tom, board } = await fixture();
    await expect(changeTeam(priya, board, { remove: [await pk(owner)] })).rejects.toThrow();
    await expect(
      changeTeam(priya, board, { add: [{ pubkey: await pk(sam), role: "admin" }] }),
    ).rejects.toThrow();
    await expect(changeTeam(sam, board, { remove: [await pk(tom)] })).rejects.toThrow();
    await expect(changeTeam(sam, board, { title: "mine" })).rejects.toThrow();
  });

  it("doesn't count such changes when a modified app signs them anyway", async () => {
    const { runtime, owner, priya, sam, tom, board, open } = await fixture();
    const forge = async (ctx: Ctx, rows: string[][], where = boardCoordinate(board)) => {
      const signer = await ctx.getSigner();
      const [change] = runtime.published.filter((e) => e.kind === KANBAN_KINDS.teamChange);
      await runtime.publish(
        [],
        await signer.signEvent({
          kind: KANBAN_KINDS.teamChange,
          created_at: Math.floor(now / 1000),
          tags: change.tags,
          content: await encryptWithViewKey(
            board.team!.firstKey,
            JSON.stringify([["a", where], ...rows]),
          ),
        }),
      );
    };
    const key = "e".repeat(64);
    await forge(sam, [
      ["remove", await pk(tom)],
      ["add", "f".repeat(64), "admin"],
    ]);
    await forge(sam, [["key", key, await pk(sam), "x"]]);
    await forge(priya, [
      ["remove", await pk(owner)],
      ["add", await pk(sam), "admin"],
    ]);
    await forge(priya, [["remove", await pk(tom)]], `32301:${await pk(owner)}:other`);
    const seen = await open(owner);
    expect(seen.participants.sort()).toEqual([await pk(sam), await pk(tom)].sort());
    expect(seen.admins).not.toContain(await pk(sam));
    expect(seen.viewKey).toBe(board.viewKey);
  });
});

describe("a person's computer", () => {
  async function withComputer() {
    const f = await fixture();
    const computer = f.user();
    const board = await changeTeam(f.sam, f.board, {
      addComputers: [{ pubkey: await pk(computer), name: "sam's laptop" }],
    });
    later();
    return { ...f, board, computer };
  }

  it("works on cards for them with its own key, and nothing else", async () => {
    const { owner, sam, computer, board, open } = await withComputer();
    const mine = await open(computer);
    const card = await createPrivateCard(computer, mine, { title: "by agent", status: "todo" });
    await createComment(computer, mine, card.id, { content: "started" });
    const seen = await open(owner);
    const [got] = await fetchPrivateCards(owner, seen);
    expect(got.authorPubkey).toBe(await pk(sam));
    expect(got.pubkey).toBe(await pk(computer)); // still shows it was the computer
    expect((await fetchComments(owner, seen))[0].authorPubkey).toBe(await pk(sam));

    const other = "f".repeat(64);
    for (const change of [
      { remove: [await pk(sam)] },
      { add: [{ pubkey: other, role: "participant" as const }] },
      { title: "x" },
      { addComputers: [{ pubkey: other, name: "x" }] },
    ]) {
      await expect(changeTeam(computer, board, change)).rejects.toThrow();
    }
  });

  it("gets the new key by itself, and stops with its person", async () => {
    const { priya, sam, tom, computer, board, open } = await withComputer();
    await changeTeam(priya, board, { remove: [await pk(tom)] });
    later();
    // Sam's own key isn't used here.
    const mine = await open(computer);
    expect(mine.team!.hasCurrentKey).toBe(true);
    await createPrivateCard(computer, mine, { title: "after", status: "todo" });
    later();
    await changeTeam(priya, board, { remove: [await pk(sam)] });
    later();
    const seen = await open(priya);
    expect(seen.team!.computers).toEqual([]);
    expect((await open(computer)).team!.hasCurrentKey).toBe(false);
    expect(await titles(priya, seen)).toEqual(["after"]); // its work stays
  });

  it("can be withdrawn by its person, and only by them", async () => {
    const { owner, priya, sam, tom, computer, board, open } = await withComputer();
    const id = await pk(computer);
    await createPrivateCard(computer, await open(computer), { title: "kept", status: "todo" });
    later();
    await changeTeam(tom, board, { removeComputers: [id] });
    expect((await open(owner)).team!.computers).toHaveLength(1);
    later();
    const seen = await changeTeam(sam, board, { removeComputers: [id] });
    expect(seen.team!.computers).toEqual([]);
    // Sam isn't an admin, so an admin's app makes the key the computer doesn't have.
    expect(seen.team!.needsKey).toBe(true);
    later();
    await renewTeamKey(priya, seen);
    expect((await open(computer)).team!.hasCurrentKey).toBe(false);
    expect(await titles(owner, await refreshTeam(owner, seen))).toEqual(["kept"]);
  });
});
