import { boardCoordinate } from "../codec/board";
import { foldDetails, foldTeam, TEAM_TAG, type TeamEvent, type TeamRoster } from "../codec/team";
import {
  BoardNotFoundError,
  NotAMaintainerError,
  NotAnAdminError,
  NotBoardOwnerError,
  type KanbanCtx,
  type SubscriptionHandle,
} from "../contracts";
import { blindedPointer } from "../crypto/blindedPointer";
import {
  decryptWithViewKey,
  encryptWithViewKey,
  generateViewKey,
  viewKeyFromNsec,
} from "../crypto/viewKey";
import { nextCreatedAt } from "../discovery/dedupe";
import { queryAll } from "../discovery/queryAll";
import { KANBAN_KINDS } from "../kinds";
import type { BoardDraft, Column, KanbanBoard } from "../types";
import { createPrivateBoard, fetchPrivateBoardByCoordinate } from "./boards";
import { adoptCards, fetchPrivateCards } from "./cards";
import { adoptComments, fetchComments } from "./comments";
import { sendInvitations } from "./invitations";

/** Where a team board's changes are kept, and read in one order. */
function mainRelay(ctx: KanbanCtx, board: KanbanBoard): string {
  return board.rawTags.find((t) => t[0] === TEAM_TAG)?.[2] || ctx.relays[0];
}

const teamPointer = (board: KanbanBoard, firstKey: string): string =>
  blindedPointer(viewKeyFromNsec(firstKey).pubkey, boardCoordinate(board));

export const isTeamBoard = (board: KanbanBoard): boolean =>
  board.isPrivate && board.rawTags.some((t) => t[0] === TEAM_TAG);

/** A private board several people run together. Its changes go to `relay`, the first by default. */
export async function createTeamBoard(
  ctx: KanbanCtx,
  draft: BoardDraft,
  relay = ctx.relays[0],
): Promise<KanbanBoard> {
  const { board } = await createPrivateBoard(ctx, { ...draft, private: true }, [
    [TEAM_TAG, "1", relay],
  ]);
  return (await openTeam(ctx, boardCoordinate(board), board.viewKey!)) ?? board;
}

/**
 * Open a team board with the key from its invitation (its first key).
 *
 * Works with any signer that belongs to it: a person's, or a computer's own. The
 * signer is only asked to decrypt newer keys addressed to it.
 */
export async function openTeam(
  ctx: KanbanCtx,
  coordinate: string,
  firstKey: string,
): Promise<KanbanBoard | null> {
  const base = await fetchPrivateBoardByCoordinate(ctx, coordinate, firstKey);
  return base && loadTeam(ctx, base, firstKey);
}

/** The same board as it is now. */
export async function refreshTeam(ctx: KanbanCtx, board: KanbanBoard): Promise<KanbanBoard> {
  const next = await openTeam(ctx, boardCoordinate(board), teamOf(board).firstKey);
  if (!next) throw new BoardNotFoundError(boardCoordinate(board));
  return next;
}

function teamOf(board: KanbanBoard) {
  if (!board.team) throw new Error("This isn't a team board, or it wasn't opened with openTeam");
  return board.team;
}

async function loadTeam(ctx: KanbanCtx, base: KanbanBoard, firstKey: string): Promise<KanbanBoard> {
  const signer = await ctx.getSigner();
  const me = await signer.getPublicKey();
  const pointer = teamPointer(base, firstKey);
  const found = await queryAll(ctx.runtime, [mainRelay(ctx, base)], {
    kinds: [KANBAN_KINDS.teamChange],
    "#b": [pointer],
  });

  const events: TeamEvent[] = [];
  for (const event of found) {
    try {
      const rows = JSON.parse(await decryptWithViewKey(firstKey, event.content)) as string[][];
      // Says which board it's for, so a change can't be replayed onto another.
      if (!rows.some((r) => r[0] === "a" && r[1] === boardCoordinate(base))) continue;
      events.push({ id: event.id, pubkey: event.pubkey, created_at: event.created_at, rows });
    } catch {
      continue;
    }
  }

  const roster = foldTeam(base, viewKeyFromNsec(firstKey).pubkey, events);
  const keys: Record<string, string> = { [roster.keys[0].id]: firstKey };
  const sealed: string[][][] = [];
  for (const event of roster.counted) {
    for (const [name, id, holder, content] of event.rows) {
      if (name !== "key" || holder !== me || !content || keys[id]) continue;
      try {
        const nsec = await signer.nip44Decrypt(event.pubkey, content);
        if (viewKeyFromNsec(nsec).pubkey === id) keys[id] = nsec;
      } catch {
        continue;
      }
    }
  }
  for (const event of roster.counted) {
    if (event.pubkey !== base.pubkey && !wasAdmin(base, roster, event)) continue;
    for (const [name, id, content] of event.rows) {
      if (name !== "sealed" || !keys[id]) continue;
      try {
        sealed.push(JSON.parse(await decryptWithViewKey(keys[id], content)) as string[][]);
      } catch {
        continue;
      }
    }
  }

  return {
    ...base,
    ...foldDetails(base, sealed),
    admins: [...roster.admins],
    participants: [...roster.people].filter((p) => p !== base.pubkey && !roster.admins.has(p)),
    // Without the current key we can still read what our older keys open.
    viewKey: keys[roster.current] ?? firstKey,
    team: {
      firstKey,
      relay: mainRelay(ctx, base),
      keys: roster.keys.flatMap((key) => (keys[key.id] ? [keys[key.id]] : [])),
      computers: [...roster.computers.values()],
      needsKey: roster.needsKey,
      hasCurrentKey: keys[roster.current] !== undefined,
      lastChange: Math.max(0, ...events.map((e) => e.created_at)),
    },
  };
}

/** Were they an admin when they wrote it? Replays the changes before it. */
function wasAdmin(base: KanbanBoard, roster: TeamRoster, event: TeamEvent): boolean {
  const before = roster.counted.slice(0, roster.counted.indexOf(event));
  return foldTeam(base, roster.keys[0].id, before).admins.has(event.pubkey);
}

export interface TeamChange {
  title?: string;
  description?: string;
  columns?: Column[];
  /** People to add, or whose role changes. Only the creator can make an admin. */
  add?: { pubkey: string; role: "admin" | "participant" }[];
  remove?: string[];
  /** The signer's own computers. */
  addComputers?: { pubkey: string; name: string }[];
  removeComputers?: string[];
}

/**
 * Change a team board and return it as it is afterwards.
 *
 * Removing someone gives everyone left a new key in the same event, so there is
 * no moment when they're off the board but can read new cards. The cost depends
 * on what that person wrote, not on the size of the board.
 */
export async function changeTeam(
  ctx: KanbanCtx,
  known: KanbanBoard,
  change: TeamChange,
  message = "",
): Promise<KanbanBoard> {
  const signer = await ctx.getSigner();
  const me = await signer.getPublicKey();
  const board = await refreshTeam(ctx, known);
  const team = teamOf(board);
  const coordinate = boardCoordinate(board);
  const isOwner = me === board.pubkey;
  const isAdmin = isOwner || board.admins.includes(me);
  const remove = change.remove ?? [];

  const onlyMine =
    !change.add?.length &&
    change.title === undefined &&
    change.description === undefined &&
    !change.columns &&
    remove.every((p) => p === me);
  if (!isAdmin && !onlyMine) throw new NotAnAdminError(me, coordinate);
  if (!isAdmin && !board.participants.includes(me)) throw new NotAMaintainerError(me, coordinate);
  if (!isOwner && change.add?.some((p) => p.role === "admin")) {
    throw new NotBoardOwnerError(me, coordinate);
  }
  if (remove.includes(board.pubkey)) throw new Error("The board's owner can't be removed");

  const rows: string[][] = [["a", coordinate]];
  for (const pubkey of remove) rows.push(["remove", pubkey]);
  for (const { pubkey, role } of change.add ?? []) rows.push(["add", pubkey, role]);
  for (const { pubkey, name } of change.addComputers ?? []) rows.push(["computer", pubkey, name]);
  for (const pubkey of change.removeComputers ?? []) rows.push(["computer-removed", pubkey]);

  const gone = new Set(remove);
  const computers = team.computers.filter(
    (c) => !gone.has(c.person) && !change.removeComputers?.includes(c.pubkey),
  );
  const losesAccess = remove.length > 0 || !!change.removeComputers?.length || team.needsKey;
  let sealKey = board.viewKey!;

  const give = async (nsec: string, to: Iterable<string>) => {
    const id = viewKeyFromNsec(nsec).pubkey;
    for (const holder of new Set(to)) {
      rows.push(["key", id, holder, await signer.nip44Encrypt(holder, nsec)]);
    }
  };
  if (isAdmin && losesAccess && !gone.has(me)) {
    const next = generateViewKey();
    sealKey = next.nsec;
    await give(next.nsec, [
      ...[board.pubkey, ...board.admins, ...board.participants].filter((p) => !gone.has(p)),
      ...(change.add ?? []).map((p) => p.pubkey),
      ...computers.map((c) => c.pubkey),
      ...(change.addComputers ?? []).map((c) => c.pubkey),
    ]);
  } else {
    // New arrivals get every newer key; the first comes with the invitation.
    const arrivals = [
      ...(change.add ?? []).map((p) => p.pubkey),
      ...(change.addComputers ?? []).map((c) => c.pubkey),
    ];
    for (const nsec of team.keys) if (nsec !== team.firstKey) await give(nsec, arrivals);
  }

  const details: string[][] = [];
  if (change.title !== undefined) details.push(["title", change.title]);
  if (change.description !== undefined) details.push(["description", change.description]);
  for (const c of change.columns ?? []) details.push(["col", c.id, c.name, String(c.order)]);
  for (const c of change.columns ? board.columns : []) {
    if (!change.columns!.some((n) => n.id === c.id)) details.push(["col-removed", c.id]);
  }
  if (details.length > 0) {
    rows.push([
      "sealed",
      viewKeyFromNsec(sealKey).pubkey,
      await encryptWithViewKey(sealKey, JSON.stringify(details)),
    ]);
  }

  // Taken before the change: afterwards their cards no longer count.
  const theirs = new Set([
    ...remove,
    ...team.computers
      .filter((c) => gone.has(c.person) || change.removeComputers?.includes(c.pubkey))
      .map((c) => c.pubkey),
  ]);
  const leaving = theirs.size > 0 && !gone.has(me);
  const cards = leaving ? await fetchPrivateCards(ctx, board) : [];
  const comments = leaving ? await fetchComments(ctx, board) : [];

  const signed = await signer.signEvent({
    kind: KANBAN_KINDS.teamChange,
    created_at: nextCreatedAt(team.lastChange),
    tags: [
      ["b", teamPointer(board, team.firstKey)],
      ["relay", team.relay],
    ],
    content: await encryptWithViewKey(team.firstKey, JSON.stringify(rows)),
  });
  await ctx.runtime.publish([team.relay], signed);

  const next = await refreshTeam(ctx, board);
  if (leaving) {
    await adoptCards(ctx, next, cards, theirs);
    await adoptComments(ctx, next, comments, theirs);
  }
  const invited = (change.add ?? []).filter(
    (p) =>
      p.pubkey !== board.pubkey &&
      !board.admins.includes(p.pubkey) &&
      !board.participants.includes(p.pubkey),
  );
  // The invitation always carries the first key; the rest is in the changes.
  await sendInvitations(ctx, { ...next, viewKey: team.firstKey }, invited, message);
  return next;
}

/** Make the key an admin's app should make when `board.team.needsKey`. */
export function renewTeamKey(ctx: KanbanCtx, board: KanbanBoard): Promise<KanbanBoard> {
  return changeTeam(ctx, board, {});
}

/** Calls back when anything on the board changes: cards, comments or the team. */
export function watchTeam(
  ctx: KanbanCtx,
  board: KanbanBoard,
  onChange: () => void,
): SubscriptionHandle {
  const team = teamOf(board);
  const since = Math.floor(Date.now() / 1000) - 60;
  const pointers = team.keys.map((k) =>
    blindedPointer(viewKeyFromNsec(k).pubkey, boardCoordinate(board)),
  );
  const people = [
    board.pubkey,
    ...board.admins,
    ...board.participants,
    ...team.computers.map((c) => c.pubkey),
  ];
  return ctx.runtime.subscribe(
    [...new Set([...ctx.relays, team.relay])],
    [
      {
        kinds: [KANBAN_KINDS.privateCard, KANBAN_KINDS.privateComment, KANBAN_KINDS.teamChange],
        "#b": pointers,
        since,
      },
      { kinds: [KANBAN_KINDS.deletion], authors: people, since },
    ],
    { onEvent: () => onChange() },
  );
}
