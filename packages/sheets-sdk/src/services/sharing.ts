// Sharing a sheet. A link carries the keys in its URL fragment (#nkeys=…), which browsers never send to a server.
//
// Collaborative sheets (every sheet the app makes now): the owner's roster (kind 33463) lists who may write, and an
// invitation (a NIP-59 gift wrap) brings one person the view keys. Nobody but the owner ever holds the anchor key;
// editors sign their own versions. Removing someone moves the sheet to new keys, so they can read nothing written
// after. Older single-writer sheets: a grant (kind 33461) gives one person the sheet's keys, NIP-44 encrypted to them.

import { naddrEncode, decode as nip19Decode } from "nostr-tools/nip19";
import { npubEncode } from "nostr-tools/nip19";

import { APP_URL, CLIENT_TAG, SHARE_HASH_PREFIX, SHEET_KINDS } from "../constants";
import type { SheetsCtx } from "../contracts";
import { decodeNKeys, encodeNKeys } from "../format/nkeys";
import type { LibraryEntry, SheetGrantPayload } from "../types";
import { coordinateFor, isHexKey, saveEntry } from "./library";
import { openSheet, relaysFor } from "./sheets";
import { buildCollabRoot, generateDocKeys } from "../format/sheetEvent";
import { buildRosterEvent, buildVersionEvent, newAuthorKey, publicKeyOf, wrapInvitation, type Invitation, type Roster } from "../collab/versions";
import { entryFromLinkKeys, linkKeys } from "../collab/sharing";
import { fetchCollabState, isCollab, sheetKeysOf } from "./collab";
import { uploadServers } from "./library";
import { editKeySigner, sanitizeServers } from "../format/blossom";

/** The relays someone reads from (their NIP-65 list), so a grant lands where they will look. */
async function inboxRelays(ctx: SheetsCtx, pubkey: string): Promise<string[]> {
  const events = await ctx.runtime.querySync(ctx.relays, { kinds: [10002], authors: [pubkey], limit: 1 }, 4500).catch(() => []);
  const newest = events.sort((a, b) => b.created_at - a.created_at)[0];
  return newest?.tags.filter((tag) => tag[0] === "r" && tag[1]?.startsWith("wss://")).map((tag) => tag[1]) ?? [];
}

function requireOwner(entry: LibraryEntry): void {
  if (entry.role !== "owner") throw new Error(`Only the owner can manage access to "${entry.title}".`);
}

async function publishGrant(ctx: SheetsCtx, entry: LibraryEntry, pubkey: string, payload: SheetGrantPayload, revoked: boolean): Promise<void> {
  const signer = await ctx.getSigner();
  const relays = [...new Set([...relaysFor(ctx, entry), ...(await inboxRelays(ctx, pubkey))])];
  const d = `${entry.id}:${pubkey}`;
  const existing = await ctx.runtime.querySync(relays, { kinds: [SHEET_KINDS.grant], authors: [await signer.getPublicKey()], "#d": [d], limit: 1 }, 4000);
  const lastAt = existing.reduce((max, event) => Math.max(max, event.created_at), 0);
  const event = await signer.signEvent({
    kind: SHEET_KINDS.grant,
    created_at: Math.max(Math.floor(Date.now() / 1000), lastAt + 1),
    tags: [
      ["d", d],
      ["p", pubkey],
      ["a", entry.coordinate],
      ["t", "sheet-grant"],
      ...(revoked ? [["revoked", "1"]] : []),
      ["client", CLIENT_TAG],
      ["encrypted", "nip44"],
    ],
    content: await signer.nip44Encrypt(pubkey, JSON.stringify(payload)),
  });
  await ctx.runtime.publish(relays, event);
}

// ---- collaborative sheets ----------------------------------------------------------------------------------------------

function requireCollabOwner(entry: LibraryEntry): { editKey: string; collab: NonNullable<LibraryEntry["collab"]> } {
  requireOwner(entry);
  if (!entry.editKey || !entry.collab) throw new Error(`Only the owner can manage access to "${entry.title}".`);
  return { editKey: entry.editKey, collab: entry.collab };
}

/** The current roster (or the one a sheet has before it is first shared), and when it was published. */
async function rosterOf(ctx: SheetsCtx, entry: LibraryEntry): Promise<{ roster: Roster; at: number }> {
  const state = await fetchCollabState(ctx, relaysFor(ctx, entry), entry, 5000);
  return { roster: state.roster ?? { v: 1, epoch: entry.collab?.epoch ?? 1, mode: entry.collab?.mode ?? "invited", members: [] }, at: state.rosterAt };
}

/** Publishes a roster strictly after the one it replaces (`after`): relays keep one per sheet, and a tie may go to the older. */
async function publishRoster(ctx: SheetsCtx, entry: LibraryEntry, roster: Roster, after: number): Promise<void> {
  const createdAt = Math.max(Math.floor(Date.now() / 1000), after + 1);
  await ctx.runtime.publish(relaysFor(ctx, entry), buildRosterEvent({ keys: sheetKeysOf(entry), roster, anchorSecret: entry.editKey as string, createdAt }));
}

/** Seals the sheet's keys (or, `revoked`, the news that access ended) to one person, on the relays they read. */
async function sendInvitation(ctx: SheetsCtx, entry: LibraryEntry, to: string, role: "editor" | "viewer", revoked = false): Promise<void> {
  const signer = await ctx.getSigner();
  const collab = entry.collab as NonNullable<LibraryEntry["collab"]>;
  const invitation: Invitation = {
    sheetId: entry.id,
    anchor: entry.editPubkey,
    viewKeys: revoked ? {} : Object.fromEntries(Object.entries(collab.viewKeys).map(([epoch, key]) => [Number(epoch), key])),
    epoch: collab.epoch,
    role,
    title: revoked ? "" : entry.title,
    ownerPubkey: await signer.getPublicKey(),
    ownerName: entry.ownerName,
    relays: entry.relayHints,
    color: entry.color,
    ...(revoked ? { revoked: true } : {}),
  };
  const wrap = await wrapInvitation(signer, to, invitation);
  await ctx.runtime.publish([...new Set([...relaysFor(ctx, entry), ...(await inboxRelays(ctx, to))])], wrap);
}

async function shareCollaborative(ctx: SheetsCtx, entry: LibraryEntry, pubkey: string, role: "viewer" | "editor"): Promise<LibraryEntry> {
  requireCollabOwner(entry);
  const { roster, at } = await rosterOf(ctx, entry);
  await publishRoster(ctx, entry, { ...roster, members: [...roster.members.filter((member) => member.pubkey !== pubkey), { pubkey, role }] }, at);
  await sendInvitation(ctx, entry, pubkey, role);
  const updated: LibraryEntry = {
    ...entry,
    sharedWith: [...entry.sharedWith.filter((person) => person.pubkey !== pubkey), { pubkey, npub: npubEncode(pubkey), role, grantedAt: Date.now() }],
  };
  await saveEntry(ctx, updated);
  return updated;
}

/**
 * Moves the sheet to new keys (a new epoch): whoever is removed, and every old link, can read nothing written from now
 * on. Everyone's edits are merged into the owner's version, which is stored under the new key; the roster moves to the
 * new epoch; the people who stay get the new key; the removed are told their access ended.
 */
async function rotateKeys(ctx: SheetsCtx, entry: LibraryEntry, removed: string[]): Promise<LibraryEntry> {
  const { editKey, collab } = requireCollabOwner(entry);
  const state = await fetchCollabState(ctx, relaysFor(ctx, entry), entry);
  const before: Roster = state.roster ?? { v: 1, epoch: collab.epoch, mode: collab.mode ?? "invited", members: [] };
  const epoch = Math.max(before.epoch, collab.epoch) + 1;
  const viewKey = generateDocKeys().viewKey;
  const linkWriteKey = before.mode === "link" ? newAuthorKey() : undefined;
  const next: LibraryEntry = {
    ...entry,
    viewKey,
    collab: { ...collab, epoch, viewKeys: { ...collab.viewKeys, [epoch]: viewKey }, mode: before.mode, ...(linkWriteKey ? { linkWriteKey } : { linkWriteKey: undefined }) },
    sharedWith: entry.sharedWith.filter((person) => !removed.includes(person.pubkey)),
  };
  const own = state.versions.find((version) => version.author === entry.editPubkey);
  if (own) {
    let root = own.root;
    if (state.versions.length > 1) {
      // Everyone's last edits, kept in the owner's version under the new key. A sheet too big to merge in memory
      // keeps the owner's version as it is.
      const opened = await openSheet(ctx, entry).catch(() => null);
      if (opened?.base) {
        const servers = sanitizeServers(ctx.hasSigner ? await uploadServers(ctx) : (ctx.servers ?? []));
        root = await buildCollabRoot(opened.base, { servers: servers.length ? servers : own.root.servers, signer: editKeySigner(editKey), env: { fetch: ctx.fetch } }, editKey);
      }
    }
    const event = buildVersionEvent({ keys: sheetKeysOf(next), epoch, root, secret: editKey, createdAt: Math.max(Math.floor(Date.now() / 1000), own.event.created_at + 1) });
    await ctx.runtime.publish(relaysFor(ctx, next), event);
    next.lastEventAt = event.created_at * 1000;
    next.lastEventId = event.id;
  }
  const roster: Roster = {
    ...before,
    epoch,
    members: before.members.filter((member) => !removed.includes(member.pubkey)),
    ...(linkWriteKey ? { linkWriter: publicKeyOf(linkWriteKey) } : {}),
  };
  await publishRoster(ctx, next, roster, state.rosterAt);
  await Promise.all([
    ...roster.members.map((member) => sendInvitation(ctx, next, member.pubkey, member.role)),
    ...removed.map((person) => sendInvitation(ctx, next, person, "viewer", true)),
  ]);
  await saveEntry(ctx, next);
  return next;
}

/** Turns editing by link on (a new edit link; earlier ones stop working) or off. */
export async function setLinkEditing(ctx: SheetsCtx, entry: LibraryEntry, on: boolean): Promise<LibraryEntry> {
  const { collab } = requireCollabOwner(entry);
  const { roster, at } = await rosterOf(ctx, entry);
  const linkWriteKey = on ? newAuthorKey() : undefined;
  const { linkWriter: _old, ...rest } = roster;
  void _old;
  await publishRoster(ctx, entry, { ...rest, mode: on ? "link" : "invited", ...(linkWriteKey ? { linkWriter: publicKeyOf(linkWriteKey) } : {}) }, at);
  const { linkWriteKey: _key, ...keys } = collab;
  void _key;
  const next: LibraryEntry = { ...entry, collab: { ...keys, mode: on ? "link" : "invited", ...(linkWriteKey ? { linkWriteKey } : {}) } };
  await saveEntry(ctx, next);
  return next;
}

// ---- both kinds -------------------------------------------------------------------------------------------------------

/**
 * Gives `pubkey` access to a sheet the signer owns. On a collaborative sheet an editor writes their own version; on
 * an older single-writer sheet an editor gets the sheet's edit key. Returns the updated entry.
 */
export async function shareSheet(ctx: SheetsCtx, entry: LibraryEntry, pubkey: string, role: "viewer" | "editor"): Promise<LibraryEntry> {
  requireOwner(entry);
  if (!isHexKey(pubkey)) throw new Error(`"${pubkey}" is not a hex public key.`);
  if (isCollab(entry)) return shareCollaborative(ctx, entry, pubkey, role);
  const signer = await ctx.getSigner();
  const now = Date.now();
  await publishGrant(
    ctx,
    entry,
    pubkey,
    {
      version: 1,
      sheetId: entry.id,
      coordinate: entry.coordinate,
      editPubkey: entry.editPubkey,
      viewKey: entry.viewKey,
      editKey: role === "editor" ? entry.editKey : undefined,
      title: entry.title,
      role,
      ownerPubkey: await signer.getPublicKey(),
      ownerName: entry.ownerName,
      grantedAt: now,
      color: entry.color,
      relayHints: entry.relayHints,
    },
    false,
  );
  const updated: LibraryEntry = {
    ...entry,
    sharedWith: [...entry.sharedWith.filter((person) => person.pubkey !== pubkey), { pubkey, npub: npubEncode(pubkey), role, grantedAt: now }],
  };
  await saveEntry(ctx, updated);
  return updated;
}

/**
 * Ends someone's access. On a collaborative sheet the sheet moves to new keys: they keep what they already saw but can
 * read and write nothing after. On an older single-writer sheet their grant is replaced by a revoked one, which stops
 * new access only (they may have kept the keys): to cut someone off there, copy the sheet to a new one.
 */
export async function revokeAccess(ctx: SheetsCtx, entry: LibraryEntry, pubkey: string): Promise<LibraryEntry> {
  requireOwner(entry);
  if (isCollab(entry)) return rotateKeys(ctx, entry, [pubkey]);
  const signer = await ctx.getSigner();
  await publishGrant(
    ctx,
    entry,
    pubkey,
    {
      version: 1,
      sheetId: entry.id,
      coordinate: entry.coordinate,
      editPubkey: entry.editPubkey,
      viewKey: entry.viewKey,
      title: entry.title,
      role: "viewer",
      ownerPubkey: await signer.getPublicKey(),
      ownerName: entry.ownerName,
      grantedAt: Date.now(),
      revoked: true,
      color: entry.color,
      relayHints: entry.relayHints,
    },
    true,
  );
  const updated: LibraryEntry = { ...entry, sharedWith: entry.sharedWith.filter((person) => person.pubkey !== pubkey) };
  await saveEntry(ctx, updated);
  return updated;
}

/**
 * A link that opens the sheet in the app. Anyone holding it can read the sheet ("view") or also change it
 * ("edit"); the keys sit in the fragment, which is never sent to a server.
 */
export function shareLink(entry: LibraryEntry, mode: "view" | "edit", options: { origin?: string; relays?: string[] } = {}): string {
  const naddr = naddrEncode({ kind: SHEET_KINDS.sheet, pubkey: entry.editPubkey, identifier: entry.id, relays: (entry.relayHints ?? options.relays ?? []).slice(0, 3) });
  if (isCollab(entry)) return `${options.origin ?? APP_URL}/s/${naddr}${SHARE_HASH_PREFIX}${encodeNKeys(linkKeys(entry, mode))}`;
  if (mode === "edit" && !entry.editKey) throw new Error(`You can't make an edit link for "${entry.title}": you only hold its view key.`);
  const keys: Record<string, string> = { viewKey: entry.viewKey };
  if (mode === "edit" && entry.editKey) keys.editKey = entry.editKey;
  return `${options.origin ?? APP_URL}/s/${naddr}${SHARE_HASH_PREFIX}${encodeNKeys(keys)}`;
}

/** The library entry a share link (or just its `naddr…#nkeys=…` part) stands for. */
export function entryFromShareLink(link: string): LibraryEntry {
  const hashAt = link.indexOf(SHARE_HASH_PREFIX);
  if (hashAt < 0) throw new Error("That link has no keys in it (#nkeys=…), so the sheet can't be opened from it.");
  const naddr = /naddr1[0-9a-z]+/.exec(link.slice(0, hashAt))?.[0];
  if (!naddr) throw new Error("That link does not name a sheet (naddr1…).");
  const decoded = nip19Decode(naddr);
  if (decoded.type !== "naddr" || decoded.data.kind !== SHEET_KINDS.sheet) throw new Error("That link is not a Formstr Sheets link.");
  const keys = decodeNKeys(link.slice(hashAt + SHARE_HASH_PREFIX.length).trim());
  if (!isHexKey(keys.viewKey)) throw new Error("The link's view key is damaged.");
  const { pubkey, identifier, relays } = decoded.data;
  const collab = entryFromLinkKeys(keys, { id: identifier, anchor: pubkey, relays });
  if (collab) return collab;
  const editKey = isHexKey(keys.editKey) ? keys.editKey : undefined;
  const now = Date.now();
  return {
    id: identifier,
    coordinate: coordinateFor(pubkey, identifier),
    editPubkey: pubkey,
    viewKey: keys.viewKey,
    editKey,
    title: "Shared spreadsheet",
    role: editKey ? "editor" : "viewer",
    ownerPubkey: "",
    createdAt: now,
    updatedAt: now,
    sharedWith: [],
    relayHints: relays,
    source: "link",
  };
}
