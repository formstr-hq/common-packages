import type { Event } from "nostr-tools";

import { boardCoordinate, mergeTags, withExtraTags, withOriginalAuthor } from "../codec/board";
import {
  CARD_MANAGED_TAGS,
  PRIVATE_CARD_MANAGED_TAGS,
  buildPrivateCardTags,
  buildPublicCardTags,
  parsePrivateCard,
  parsePublicCard,
} from "../codec/card";
import { mergeCardVersions, stampChanges, type CardVersion } from "../codec/cardMerge";
import { computeRank } from "../codec/rank";
import { NotAMaintainerError, NotEventAuthorError, type KanbanCtx } from "../contracts";
import { blindedPointer } from "../crypto/blindedPointer";
import { decryptWithViewKey, encryptWithViewKey, viewKeyFromNsec } from "../crypto/viewKey";
import { newestByDTag, nextCreatedAt, supersedes } from "../discovery/dedupe";
import { collectDeleted, isDeleted } from "../discovery/deletions";
import { queryAll, spreadCreatedAt } from "../discovery/queryAll";
import { KANBAN_KINDS } from "../kinds";
import type { CardDraft, KanbanBoard, KanbanCard } from "../types";
import { canEditCards, cardWriters, personOf } from "./access";
import { resolveBoardViewKey } from "./boards";

const coordinateOf = (event: Event): string =>
  `${event.kind}:${event.pubkey}:${event.tags.find((t) => t[0] === "d")?.[1] ?? ""}`;

export { canAdminister, canEditCards } from "./access";

async function assertMaintainer(ctx: KanbanCtx, board: KanbanBoard): Promise<string> {
  const signer = await ctx.getSigner();
  const pubkey = await signer.getPublicKey();
  if (!canEditCards(board, pubkey)) {
    throw new NotAMaintainerError(pubkey, boardCoordinate(board));
  }
  return pubkey;
}

async function publishCard(
  ctx: KanbanCtx,
  tags: string[][],
  createdAt: number,
): Promise<KanbanCard> {
  const signer = await ctx.getSigner();
  const signed = await signer.signEvent({
    kind: KANBAN_KINDS.publicCard,
    created_at: createdAt,
    tags,
    content: "",
  });
  await ctx.runtime.publish(ctx.relays, signed);

  const card = parsePublicCard(signed);
  if (!card) throw new Error("Built an unparseable card event");
  return card;
}

export async function createCard(
  ctx: KanbanCtx,
  board: KanbanBoard,
  draft: CardDraft,
): Promise<KanbanCard> {
  await assertMaintainer(ctx, board);

  let rank = draft.rank;
  if (rank === undefined) {
    const existing = await fetchCards(ctx, board);
    const columnRanks = existing
      .filter((c) => c.status === draft.status)
      .map((c) => c.rank)
      .sort((a, b) => a - b);
    rank = computeRank(columnRanks, columnRanks.length);
  }

  const tags = withExtraTags(
    buildPublicCardTags(draft, crypto.randomUUID(), boardCoordinate(board), rank),
    draft.extraTags,
    CARD_MANAGED_TAGS,
  );
  return publishCard(ctx, tags, nextCreatedAt());
}

export async function updateCard(
  ctx: KanbanCtx,
  board: KanbanBoard,
  card: KanbanCard,
  changes: Partial<CardDraft>,
): Promise<KanbanCard> {
  const editor = await assertMaintainer(ctx, board);

  const draft: CardDraft = {
    title: changes.title ?? card.title,
    description: changes.description ?? card.description,
    status: changes.status ?? card.status,
    attachments: changes.attachments ?? card.attachments,
    assignees: changes.assignees ?? card.assignees,
    labels: changes.labels ?? card.labels,
    links: changes.links ?? card.links,
  };
  const rank = changes.rank ?? card.rank;

  // Merge, never rebuild. This is what stops an edit from stripping a tracker
  // card's k/refs tags — kanbanstr's data-loss bug §6.2.
  let tags = mergeTags(
    card.rawTags,
    buildPublicCardTags(draft, card.id, card.boardCoordinate, rank),
    CARD_MANAGED_TAGS,
  );
  tags = withExtraTags(tags, changes.extraTags, CARD_MANAGED_TAGS);
  if (editor !== card.authorPubkey) tags = withOriginalAuthor(tags, card.authorPubkey);
  return publishCard(ctx, tags, nextCreatedAt(card.createdAt));
}

export async function moveCard(
  ctx: KanbanCtx,
  board: KanbanBoard,
  cards: KanbanCard[],
  cardId: string,
  targetStatus: string,
  targetIndex: number,
): Promise<KanbanCard> {
  const card = cards.find((c) => c.id === cardId);
  if (!card) throw new Error(`Card not found in the supplied list: ${cardId}`);

  const columnRanks = cards
    .filter((c) => c.status === targetStatus && c.id !== cardId)
    .map((c) => c.rank)
    .sort((a, b) => a - b);

  return updateCard(ctx, board, card, {
    status: targetStatus,
    rank: computeRank(columnRanks, targetIndex),
  });
}

export async function fetchCards(ctx: KanbanCtx, board: KanbanBoard): Promise<KanbanCard[]> {
  const coordinate = boardCoordinate(board);
  const events = await queryAll(ctx.runtime, ctx.relays, {
    kinds: [KANBAN_KINDS.publicCard],
    "#a": [coordinate],
  });
  if (events.length === 0) return [];

  const allowed = new Set([board.pubkey, ...board.admins, ...board.participants]);
  const authored = events.filter((event) => allowed.has(event.pubkey));

  const deletions = await queryAll(ctx.runtime, ctx.relays, {
    kinds: [KANBAN_KINDS.deletion],
    authors: [...allowed],
  });
  const deleted = collectDeleted(deletions);

  const live = authored.filter((event) => !isDeleted(event, deleted, coordinateOf));

  const cards: KanbanCard[] = [];
  for (const event of newestByDTag(live).values()) {
    const card = parsePublicCard(event);
    if (card) cards.push(card);
  }
  return cards.sort((a, b) => a.rank - b.rank);
}

// ── Private path (NIP-100E) ─────────────────────────────

/** The `b` tag every card on this board carries. Doc 05 §2. */
export function boardPointer(board: KanbanBoard, viewKeyNsec: string): string {
  return blindedPointer(viewKeyFromNsec(viewKeyNsec).pubkey, boardCoordinate(board));
}

async function publishPrivateCard(
  ctx: KanbanCtx,
  innerTags: string[][],
  pointer: string,
  viewKeyNsec: string,
  createdAt: number,
): Promise<KanbanCard> {
  const signer = await ctx.getSigner();
  const dTag = innerTags.find((t) => t[0] === "d")?.[1] ?? "";
  const content = await encryptWithViewKey(viewKeyNsec, JSON.stringify(innerTags));

  const signed = await signer.signEvent({
    kind: KANBAN_KINDS.privateCard,
    created_at: createdAt,
    tags: [
      ["d", dTag],
      ["b", pointer],
    ],
    content,
  });
  await ctx.runtime.publish(ctx.relays, signed);

  const card = parsePrivateCard(signed, innerTags);
  if (!card) throw new Error("Built an unparseable private card event");
  return card;
}

export async function createPrivateCard(
  ctx: KanbanCtx,
  board: KanbanBoard,
  draft: CardDraft,
): Promise<KanbanCard> {
  await assertMaintainer(ctx, board);
  const viewKeyNsec = await resolveBoardViewKey(ctx, board);

  let rank = draft.rank;
  if (rank === undefined) {
    const existing = await fetchPrivateCards(ctx, board);
    const columnRanks = existing
      .filter((c) => c.status === draft.status)
      .map((c) => c.rank)
      .sort((a, b) => a - b);
    rank = computeRank(columnRanks, columnRanks.length);
  }

  const createdAt = nextCreatedAt();
  const inner = withExtraTags(
    buildPrivateCardTags(draft, draft.id ?? crypto.randomUUID(), boardCoordinate(board), rank),
    draft.extraTags,
    PRIVATE_CARD_MANAGED_TAGS,
  );
  return publishPrivateCard(
    ctx,
    [...inner, ["created", String(createdAt)]],
    boardPointer(board, viewKeyNsec),
    viewKeyNsec,
    createdAt,
  );
}

export async function updatePrivateCard(
  ctx: KanbanCtx,
  board: KanbanBoard,
  card: KanbanCard,
  changes: Partial<CardDraft>,
): Promise<KanbanCard> {
  const editor = await assertMaintainer(ctx, board);

  // Editing a card against the wrong board loses it entirely: the republish would
  // carry THIS board's blinded pointer but the card's own `a` coordinate, so the
  // supplied board discards it on the §7 step-2 check while the owning board can
  // no longer find it under the new pointer — and the new version has already
  // superseded the old one at that coordinate. Refuse instead.
  if (card.boardCoordinate !== boardCoordinate(board)) {
    throw new Error(
      `Card ${card.id} belongs to ${card.boardCoordinate}, not ${boardCoordinate(board)}`,
    );
  }

  const viewKeyNsec = await resolveBoardViewKey(ctx, board);
  const current = await latestVersion(ctx, board, viewKeyNsec, card);

  const draft: CardDraft = {
    title: changes.title ?? current.title,
    description: changes.description ?? current.description,
    status: changes.status ?? current.status,
    attachments: changes.attachments ?? current.attachments,
    assignees: changes.assignees ?? current.assignees,
    labels: changes.labels ?? current.labels,
    links: changes.links ?? current.links,
  };
  const rank = changes.rank ?? current.rank;

  const inner = withExtraTags(
    mergeTags(
      current.rawTags,
      buildPrivateCardTags(draft, card.id, card.boardCoordinate, rank),
      PRIVATE_CARD_MANAGED_TAGS,
    ),
    changes.extraTags,
    PRIVATE_CARD_MANAGED_TAGS,
  );
  return republish(ctx, board, viewKeyNsec, current, inner, editor);
}

/**
 * The card as it is on the relays now, merged with the copy the caller has.
 *
 * Read again before every write. A relay keeps one version per key, so writing
 * from an old copy would replace this account's own newer changes, made on
 * another device, and merging can't bring back what no longer exists.
 */
async function latestVersion(
  ctx: KanbanCtx,
  board: KanbanBoard,
  viewKeyNsec: string,
  card: KanbanCard,
): Promise<KanbanCard> {
  const versions = (await fetchVersions(ctx, board, viewKeyNsec, card.id)).get(card.id) ?? [];
  if (!versions.some((v) => v.id === card.eventId)) versions.push(asVersion(card));
  return cardOf(versions) ?? card;
}

/** Pointer to key, for every key we hold: a team board's older cards stay under older keys. */
export function pointerKeys(board: KanbanBoard, viewKeyNsec: string): Map<string, string> {
  const keys = new Set([viewKeyNsec, ...(board.team?.keys ?? [])]);
  return new Map([...keys].map((nsec) => [boardPointer(board, nsec), nsec]));
}

/** The key an event says it's under. Throws if we don't hold it. */
export function keyFor(keys: Map<string, string>, event: Event): string {
  const key = keys.get(event.tags.find((t) => t[0] === "b")?.[1] ?? "");
  if (!key) throw new Error("Not under a key we hold");
  return key;
}

/**
 * Sign again, under the current key, the cards that depend on someone who left.
 * Only signers on the board count, so without this their cards would vanish and
 * their changes to other people's would come undone.
 */
export async function adoptCards(
  ctx: KanbanCtx,
  board: KanbanBoard,
  cards: KanbanCard[],
  leaving: Set<string>,
): Promise<void> {
  const editor = await (await ctx.getSigner()).getPublicKey();
  const viewKeyNsec = await resolveBoardViewKey(ctx, board);
  const theirs = cards.filter(
    (card) =>
      leaving.has(card.pubkey) || Object.values(card.changedBy ?? {}).some((p) => leaving.has(p)),
  );
  for (const [i, card] of theirs.entries()) {
    const inner =
      card.authorPubkey === editor
        ? card.rawTags
        : withOriginalAuthor(card.rawTags, card.authorPubkey);
    const createdAt = nextCreatedAt(card.createdAt) + spreadCreatedAt(i);
    await publishPrivateCard(
      ctx,
      stampChanges(card.rawTags, inner, createdAt, editor),
      boardPointer(board, viewKeyNsec),
      viewKeyNsec,
      createdAt,
    );
  }
}

const asVersion = (card: KanbanCard): CardVersion => ({
  id: card.eventId,
  pubkey: card.pubkey,
  created_at: card.createdAt,
  inner: card.rawTags,
});

/** Sign a changed payload over `current`, saying which fields changed. */
function republish(
  ctx: KanbanCtx,
  board: KanbanBoard,
  viewKeyNsec: string,
  current: KanbanCard,
  inner: string[][],
  editor: string,
): Promise<KanbanCard> {
  const next =
    editor === current.authorPubkey ? inner : withOriginalAuthor(inner, current.authorPubkey);
  const createdAt = nextCreatedAt(current.createdAt);
  return publishPrivateCard(
    ctx,
    stampChanges(current.rawTags, next, createdAt, editor),
    boardPointer(board, viewKeyNsec),
    viewKeyNsec,
    createdAt,
  );
}

export async function movePrivateCard(
  ctx: KanbanCtx,
  board: KanbanBoard,
  cards: KanbanCard[],
  cardId: string,
  targetStatus: string,
  targetIndex: number,
): Promise<KanbanCard> {
  const card = cards.find((c) => c.id === cardId);
  if (!card) throw new Error(`Card not found in the supplied list: ${cardId}`);

  const columnRanks = cards
    .filter((c) => c.status === targetStatus && c.id !== cardId)
    .map((c) => c.rank)
    .sort((a, b) => a - b);

  return updatePrivateCard(ctx, board, card, {
    status: targetStatus,
    rank: computeRank(columnRanks, targetIndex),
  });
}

/**
 * Doc 05 §7, in order:
 *   1. decrypt under the board key — a failure means the writer had no key
 *   2. inner `a` must equal this board's coordinate — blocks cross-posting
 *   3. author must be the board owner or a maintainer — blocks card injection
 *   4. merge everyone's versions of each `d`, field by field (codec/cardMerge)
 *
 * One relay-side filter on `b`, one on deletions. No client-side scan of a
 * global kind, and no signer round trip per card.
 */
export async function fetchPrivateCards(ctx: KanbanCtx, board: KanbanBoard): Promise<KanbanCard[]> {
  const viewKeyNsec = await resolveBoardViewKey(ctx, board);
  const cards: KanbanCard[] = [];
  for (const versions of (await fetchVersions(ctx, board, viewKeyNsec)).values()) {
    const card = cardOf(versions);
    if (card) cards.push({ ...card, authorPubkey: personOf(board, card.authorPubkey) });
  }
  // Two cards added at once get the same rank; the id keeps everyone's order the same.
  return cards.sort((a, b) => a.rank - b.rank || (a.id < b.id ? -1 : 1));
}

/** Every usable version of the board's cards (or of one), by the card's `d`. */
async function fetchVersions(
  ctx: KanbanCtx,
  board: KanbanBoard,
  viewKeyNsec: string,
  cardId?: string,
): Promise<Map<string, CardVersion[]>> {
  const coordinate = boardCoordinate(board);
  const keys = pointerKeys(board, viewKeyNsec);
  const versions = new Map<string, CardVersion[]>();

  const events = await queryAll(ctx.runtime, ctx.relays, {
    kinds: [KANBAN_KINDS.privateCard],
    "#b": [...keys.keys()],
    ...(cardId === undefined ? {} : { "#d": [cardId] }),
  });
  const allowed = cardWriters(board);
  const authored = events.filter((event) => allowed.has(event.pubkey));
  if (authored.length === 0) return versions;

  const deleted = collectDeleted(
    await queryAll(ctx.runtime, ctx.relays, {
      kinds: [KANBAN_KINDS.deletion],
      authors: [...allowed],
    }),
  );

  for (const event of authored) {
    if (isDeleted(event, deleted, coordinateOf)) continue;
    // Decrypt before merging: the `a` check needs plaintext, and a payload that
    // fails it must not get to change the real card.
    try {
      const inner = JSON.parse(
        await decryptWithViewKey(keyFor(keys, event), event.content),
      ) as unknown;
      if (!Array.isArray(inner)) continue;
      const tags = inner as string[][];
      if (tags.find((t) => t[0] === "a")?.[1] !== coordinate) continue;
      const dTag = event.tags.find((t) => t[0] === "d")?.[1] ?? "";
      if (tags.find((t) => t[0] === "d")?.[1] !== dTag) continue;
      const version = {
        id: event.id,
        pubkey: event.pubkey,
        created_at: event.created_at,
        inner: tags,
      };
      versions.set(dTag, [...(versions.get(dTag) ?? []), version]);
    } catch {
      continue;
    }
  }
  return versions;
}

/** The card its versions add up to. */
function cardOf(versions: CardVersion[]): KanbanCard | null {
  const merged = mergeCardVersions(latestPerSigner(versions));
  if (!merged) return null;
  const { newest, inner, changedBy } = merged;
  const dTag = inner.find((t) => t[0] === "d")?.[1] ?? "";
  const card = parsePrivateCard(
    { ...newest, kind: KANBAN_KINDS.privateCard, tags: [["d", dTag]], content: "", sig: "" },
    inner,
  );
  return card && { ...card, changedBy };
}

/** Relays that missed an edit still serve the signer's older version. NIP-01 says which counts. */
function latestPerSigner(versions: CardVersion[]): CardVersion[] {
  const latest = new Map<string, CardVersion>();
  for (const version of versions) {
    const previous = latest.get(version.pubkey);
    if (!previous || supersedes(version, previous)) latest.set(version.pubkey, version);
  }
  return [...latest.values()];
}

/**
 * Take a card off the board without a tombstone, or put it back.
 *
 * NIP-09 lets only a card's own author delete it, so this is how anyone else
 * with write access removes one. `binned` is an ordinary edit every reader
 * honours, it is reversible, and it survives later edits because neither
 * managed-tag list owns it.
 */
export async function binCard(
  ctx: KanbanCtx,
  board: KanbanBoard,
  card: KanbanCard,
  binned = true,
): Promise<KanbanCard> {
  const editor = await assertMaintainer(ctx, board);

  // Same trap as updatePrivateCard: republishing against the wrong board would
  // carry this board's pointer and the card's own coordinate, losing it from both.
  if (card.boardCoordinate !== boardCoordinate(board)) {
    throw new Error(
      `Card ${card.id} belongs to ${card.boardCoordinate}, not ${boardCoordinate(board)}`,
    );
  }

  const binTags = (tags: string[][]) => {
    const rest = tags.filter((t) => t[0] !== "binned");
    return binned ? [...rest, ["binned"]] : rest;
  };

  if (!card.isPrivate) {
    let tags = binTags(card.rawTags);
    if (editor !== card.authorPubkey) tags = withOriginalAuthor(tags, card.authorPubkey);
    return publishCard(ctx, tags, nextCreatedAt(card.createdAt));
  }

  const viewKeyNsec = await resolveBoardViewKey(ctx, board);
  const current = await latestVersion(ctx, board, viewKeyNsec, card);
  return republish(ctx, board, viewKeyNsec, current, binTags(current.rawTags), editor);
}

/**
 * Retract a card by tombstoning it.
 *
 * The check is against `card.pubkey` — who signed this version — not
 * `authorPubkey`, because that is what NIP-09 binds a deletion to. After a key
 * rotation republished someone else's card, the rotator signs it and so only the
 * rotator can retract it; the original author bins it instead (`binCard`).
 */
export async function deleteCard(ctx: KanbanCtx, card: KanbanCard): Promise<void> {
  const signer = await ctx.getSigner();
  const pubkey = await signer.getPublicKey();
  const kind = card.isPrivate ? KANBAN_KINDS.privateCard : KANBAN_KINDS.publicCard;
  if (card.pubkey !== pubkey) {
    throw new NotEventAuthorError(pubkey, `${kind}:${card.pubkey}:${card.id}`);
  }

  const signed = await signer.signEvent({
    kind: KANBAN_KINDS.deletion,
    created_at: nextCreatedAt(),
    tags: [
      ["e", card.eventId],
      ["a", `${kind}:${card.pubkey}:${card.id}`],
      ["k", String(kind)],
    ],
    content: "",
  });
  await ctx.runtime.publish(ctx.relays, signed);
}
