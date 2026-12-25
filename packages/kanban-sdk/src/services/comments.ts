import type { Event } from "nostr-tools";

import { boardCoordinate, mergeTags, withExtraTags } from "../codec/board";
import { COMMENT_MANAGED_TAGS, buildCommentTags, parseComment } from "../codec/comment";
import { NotEventAuthorError, type KanbanCtx } from "../contracts";
import { decryptWithViewKey, encryptWithViewKey } from "../crypto/viewKey";
import { nextCreatedAt, supersedes } from "../discovery/dedupe";
import { collectDeleted, isDeleted } from "../discovery/deletions";
import { queryAll, spreadCreatedAt } from "../discovery/queryAll";
import { KANBAN_KINDS } from "../kinds";
import type { CommentDraft, KanbanBoard, KanbanComment } from "../types";
import { resolveBoardViewKey } from "./boards";
import { cardWriters, personOf } from "./access";
import { boardPointer, keyFor, pointerKeys } from "./cards";

const coordinateOf = (event: Event): string =>
  `${event.kind}:${event.pubkey}:${event.tags.find((t) => t[0] === "d")?.[1] ?? ""}`;

/**
 * Doc 05 §5b: anyone with the board's key may comment, not only its writers.
 * That includes viewers carried over from the removed Viewer role — commenting
 * was the one thing they could do, and this release does not take it away.
 */
export function canComment(board: KanbanBoard, pubkey: string): boolean {
  if (!pubkey) return false;
  if (board.pubkey === pubkey) return true;
  return (
    board.admins.includes(pubkey) ||
    board.participants.includes(pubkey) ||
    !!board.team?.computers.some((c) => c.pubkey === pubkey) ||
    board.legacyViewers.includes(pubkey)
  );
}

async function assertCommenter(ctx: KanbanCtx, board: KanbanBoard): Promise<string> {
  const signer = await ctx.getSigner();
  const pubkey = await signer.getPublicKey();
  if (!canComment(board, pubkey)) {
    throw new Error(`${pubkey} cannot comment on ${boardCoordinate(board)}`);
  }
  return pubkey;
}

async function publishComment(
  ctx: KanbanCtx,
  innerTags: string[][],
  pointer: string,
  viewKeyNsec: string,
  createdAt: number,
): Promise<KanbanComment> {
  const signer = await ctx.getSigner();
  const dTag = innerTags.find((t) => t[0] === "d")?.[1] ?? "";
  const content = await encryptWithViewKey(viewKeyNsec, JSON.stringify(innerTags));

  const signed = await signer.signEvent({
    kind: KANBAN_KINDS.privateComment,
    created_at: createdAt,
    tags: [
      ["d", dTag],
      ["b", pointer],
    ],
    content,
  });
  await ctx.runtime.publish(ctx.relays, signed);

  const comment = parseComment(signed, innerTags);
  if (!comment) throw new Error("Built an unparseable comment event");
  return comment;
}

export async function createComment(
  ctx: KanbanCtx,
  board: KanbanBoard,
  cardId: string,
  draft: CommentDraft,
): Promise<KanbanComment> {
  await assertCommenter(ctx, board);
  const viewKeyNsec = await resolveBoardViewKey(ctx, board);

  const inner = withExtraTags(
    buildCommentTags(draft, draft.id ?? crypto.randomUUID(), boardCoordinate(board), cardId),
    draft.extraTags,
    COMMENT_MANAGED_TAGS,
  );
  return publishComment(ctx, inner, boardPointer(board, viewKeyNsec), viewKeyNsec, nextCreatedAt());
}

export async function updateComment(
  ctx: KanbanCtx,
  board: KanbanBoard,
  comment: KanbanComment,
  changes: Partial<CommentDraft>,
): Promise<KanbanComment> {
  const editor = await assertCommenter(ctx, board);
  // Only its author can change what a comment says.
  if (editor !== comment.authorPubkey && editor !== comment.pubkey) {
    throw new NotEventAuthorError(
      editor,
      `${KANBAN_KINDS.privateComment}:${comment.authorPubkey}:${comment.id}`,
    );
  }
  const viewKeyNsec = await resolveBoardViewKey(ctx, board);

  const draft: CommentDraft = {
    content: changes.content ?? comment.content,
    mentions: changes.mentions ?? comment.mentions,
    replyTo: changes.replyTo ?? comment.replyTo,
  };

  const inner = withExtraTags(
    mergeTags(
      comment.rawTags,
      buildCommentTags(draft, comment.id, comment.boardCoordinate, comment.cardId),
      COMMENT_MANAGED_TAGS,
    ),
    changes.extraTags,
    COMMENT_MANAGED_TAGS,
  );

  return publishComment(
    ctx,
    inner,
    boardPointer(board, viewKeyNsec),
    viewKeyNsec,
    nextCreatedAt(comment.createdAt),
  );
}

/**
 * Comments for one card, or for the whole board when `cardId` is omitted. Same
 * §7 pipeline as cards — decrypt, check the inner `a`, check the author, resolve
 * per `d` — except step 3 admits members as well as maintainers.
 */
export async function fetchComments(
  ctx: KanbanCtx,
  board: KanbanBoard,
  cardId?: string,
): Promise<KanbanComment[]> {
  const viewKeyNsec = await resolveBoardViewKey(ctx, board);
  const coordinate = boardCoordinate(board);

  const keys = pointerKeys(board, viewKeyNsec);
  const events = await queryAll(ctx.runtime, ctx.relays, {
    kinds: [KANBAN_KINDS.privateComment],
    "#b": [...keys.keys()],
  });

  const allowed = new Set([...cardWriters(board), ...board.legacyViewers]);
  const authored = events.filter((event) => allowed.has(event.pubkey));
  if (authored.length === 0) return [];

  const deleted = collectDeleted(
    await queryAll(ctx.runtime, ctx.relays, {
      kinds: [KANBAN_KINDS.deletion],
      authors: [...allowed],
    }),
  );

  // Newest version per comment AND author. Anyone with the key can publish under
  // somebody else's `d`; that makes a comment of their own, never a new version
  // of the original.
  const newest = new Map<string, { event: Event; comment: KanbanComment }>();
  for (const event of authored) {
    if (isDeleted(event, deleted, coordinateOf)) continue;
    let inner: string[][];
    try {
      const payload = JSON.parse(
        await decryptWithViewKey(keyFor(keys, event), event.content),
      ) as unknown;
      if (!Array.isArray(payload)) continue;
      inner = payload as string[][];
    } catch {
      continue;
    }
    if (inner.find((t) => t[0] === "a")?.[1] !== coordinate) continue;
    const comment = parseComment(event, inner);
    if (!comment) continue;
    comment.authorPubkey = commentAuthor(board, event, inner);
    comment.rotated = comment.authorPubkey !== personOf(board, event.pubkey);
    // Signed again later, but it's as old as it was.
    const written = Number.parseInt(inner.find((t) => t[0] === "written")?.[1] ?? "", 10);
    if (comment.rotated && written < event.created_at) comment.createdAt = written;
    const key = `${comment.id}:${comment.authorPubkey}`;
    const previous = newest.get(key);
    if (!previous || supersedes(event, previous.event)) newest.set(key, { event, comment });
  }

  const comments = [...newest.values()].map((entry) => entry.comment);
  // Oldest first: a comment thread reads in the order it was written.
  comments.sort((a, b) => a.createdAt - b.createdAt || (a.eventId < b.eventId ? -1 : 1));

  // The id belongs to whoever used it first; a later author's gets its own.
  const taken = new Set<string>();
  for (const comment of comments) {
    if (taken.has(comment.id)) comment.id = `${comment.id}:${comment.authorPubkey}`;
    taken.add(comment.id);
  }
  return cardId ? comments.filter((comment) => comment.cardId === cardId) : comments;
}

/**
 * Who wrote a comment: whoever signed it. A payload can claim any author, so
 * the claim only counts from those who re-sign comments when someone leaves or
 * the key changes: the creator, and a team board's admins.
 */
function commentAuthor(board: KanbanBoard, event: Event, inner: string[][]): string {
  const mayAdopt =
    event.pubkey === board.pubkey || (!!board.team && board.admins.includes(event.pubkey));
  const claimed = mayAdopt ? inner.find((t) => t[0] === "rotated-author")?.[1] : undefined;
  return claimed ?? personOf(board, event.pubkey);
}

/** `adoptCards`, for comments. They keep saying who wrote them. */
export async function adoptComments(
  ctx: KanbanCtx,
  board: KanbanBoard,
  comments: KanbanComment[],
  leaving: Set<string>,
): Promise<void> {
  const viewKeyNsec = await resolveBoardViewKey(ctx, board);
  for (const [i, comment] of comments.filter((c) => leaving.has(c.pubkey)).entries()) {
    const rest = comment.rawTags.filter((t) => t[0] !== "rotated-author" && t[0] !== "written");
    await publishComment(
      ctx,
      [...rest, ["rotated-author", comment.authorPubkey], ["written", String(comment.createdAt)]],
      boardPointer(board, viewKeyNsec),
      viewKeyNsec,
      nextCreatedAt(comment.createdAt) + spreadCreatedAt(i),
    );
  }
}

/** Same NIP-09 rule as `deleteCard`: only the signer of this version can retract it. */
export async function deleteComment(ctx: KanbanCtx, comment: KanbanComment): Promise<void> {
  const signer = await ctx.getSigner();
  const pubkey = await signer.getPublicKey();
  if (comment.pubkey !== pubkey) {
    throw new NotEventAuthorError(
      pubkey,
      `${KANBAN_KINDS.privateComment}:${comment.pubkey}:${comment.id}`,
    );
  }

  const signed = await signer.signEvent({
    kind: KANBAN_KINDS.deletion,
    created_at: nextCreatedAt(),
    tags: [
      ["e", comment.eventId],
      ["a", `${KANBAN_KINDS.privateComment}:${comment.pubkey}:${comment.id}`],
      ["k", String(KANBAN_KINDS.privateComment)],
    ],
    content: "",
  });
  await ctx.runtime.publish(ctx.relays, signed);
}
