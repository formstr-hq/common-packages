// The user's library: one kind 33462 entry per sheet they own (encrypted to themselves), plus a kind 33461
// grant per sheet shared with them (encrypted to them by the owner). Same records the app reads and writes
// (LibraryProvider there), so a sheet made here shows up in the app and the other way round.

import type { Event } from "nostr-tools";
import { npubEncode } from "nostr-tools/nip19";

import { SHEET_KINDS } from "../constants";
import { sha256Hex } from "../format/hash";
import type { SheetsCtx } from "../contracts";
import type { CollabKeys, Collaborator, LibraryEntry, SheetGrantPayload, SheetIndexPayload, SheetMetaPayload } from "../types";
import { KIND_INVITE, unwrapInvitation } from "../collab/versions";
import { entryFromInvitation, latestInvitations, type ReceivedInvitation } from "../collab/sharing";

export function coordinateFor(editPubkey: string, sheetId: string): string {
  return `${SHEET_KINDS.sheet}:${editPubkey}:${sheetId}`;
}

export function parseCoordinate(coordinate: string): { kind: number; pubkey: string; id: string } | null {
  const [kindText, pubkey, ...rest] = coordinate.split(":");
  const kind = Number(kindText);
  const id = rest.join(":");
  if (!Number.isFinite(kind) || !pubkey || !id) return null;
  return { kind, pubkey, id };
}

export function isHexKey(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
}

function normalizeCollaborator(raw: unknown): Collaborator | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<Collaborator>;
  if (!isHexKey(item.pubkey) || (item.role !== "viewer" && item.role !== "editor")) return null;
  return { pubkey: item.pubkey, npub: item.npub || npubEncode(item.pubkey), name: item.name, picture: item.picture, role: item.role, grantedAt: item.grantedAt };
}

/** A collaborative sheet's keys as stored; undefined when absent or unusable. */
function normalizeCollab(raw: unknown): CollabKeys | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const item = raw as Partial<CollabKeys>;
  if (typeof item.epoch !== "number" || !item.viewKeys || typeof item.viewKeys !== "object") return undefined;
  const viewKeys: Record<string, string> = {};
  for (const [epoch, key] of Object.entries(item.viewKeys)) if (isHexKey(key)) viewKeys[epoch] = key;
  return {
    epoch: item.epoch,
    viewKeys,
    ...(isHexKey(item.linkWriteKey) ? { linkWriteKey: item.linkWriteKey } : {}),
    ...(item.mode === "invited" || item.mode === "link" ? { mode: item.mode } : {}),
  };
}

/** A library entry as stored, checked and with defaults filled in; null when it is unusable. */
export function normalizeEntry(raw: unknown): LibraryEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<LibraryEntry>;
  if (!isHexKey(item.viewKey)) return null;
  let editPubkey = item.editPubkey;
  let id = item.id;
  if ((!editPubkey || !id) && typeof item.coordinate === "string") {
    const parsed = parseCoordinate(item.coordinate);
    if (parsed) {
      editPubkey = editPubkey || parsed.pubkey;
      id = id || parsed.id;
    }
  }
  if (!editPubkey || !id) return null;
  if (item.editKey != null && !isHexKey(item.editKey)) return null;
  const role = item.role === "owner" || item.role === "editor" || item.role === "viewer" ? item.role : "viewer";
  return {
    id,
    coordinate: typeof item.coordinate === "string" && item.coordinate ? item.coordinate : coordinateFor(editPubkey, id),
    editPubkey,
    viewKey: item.viewKey,
    editKey: item.editKey,
    title: typeof item.title === "string" && item.title.trim() ? item.title : "Untitled spreadsheet",
    role,
    ownerPubkey: typeof item.ownerPubkey === "string" ? item.ownerPubkey : "",
    ownerName: item.ownerName,
    ownerPicture: item.ownerPicture,
    createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
    updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : Date.now(),
    lastOpenedAt: item.lastOpenedAt,
    sharedWith: Array.isArray(item.sharedWith) ? item.sharedWith.map(normalizeCollaborator).filter((value): value is Collaborator => !!value) : [],
    template: item.template,
    color: item.color,
    relayHints: Array.isArray(item.relayHints) ? item.relayHints.filter((relay) => typeof relay === "string") : undefined,
    lastEventAt: item.lastEventAt,
    lastEventId: item.lastEventId,
    source: item.source ?? (role === "owner" ? "owned" : "link"),
    storedBytes: item.storedBytes,
    // Kept as it is: an entry saved back without it would turn a collaborative sheet into a single-writer one.
    ...(normalizeCollab(item.collab) ? { collab: normalizeCollab(item.collab) } : {}),
  };
}

/** The library entry a grant gives its recipient; null for a revoked or malformed grant. */
export function grantToEntry(event: Pick<Event, "pubkey" | "created_at">, payload: SheetGrantPayload): LibraryEntry | null {
  if (payload.revoked) return null;
  if (!isHexKey(payload.viewKey) || !isHexKey(payload.editPubkey)) return null;
  if (payload.role !== "viewer" && payload.role !== "editor") return null;
  const coordinate = payload.coordinate || coordinateFor(payload.editPubkey, payload.sheetId);
  const id = payload.sheetId || parseCoordinate(coordinate)?.id;
  if (!id) return null;
  const editKey = payload.role === "editor" && isHexKey(payload.editKey) ? payload.editKey : undefined;
  return {
    id,
    coordinate,
    editPubkey: payload.editPubkey,
    viewKey: payload.viewKey,
    editKey,
    title: payload.title || "Shared spreadsheet",
    role: editKey ? "editor" : "viewer",
    ownerPubkey: payload.ownerPubkey || event.pubkey,
    ownerName: payload.ownerName,
    createdAt: payload.grantedAt || event.created_at * 1000,
    updatedAt: payload.grantedAt || event.created_at * 1000,
    sharedWith: [],
    color: payload.color,
    relayHints: payload.relayHints,
    source: "grant",
  };
}

const dTag = (event: Event) => event.tags.find((tag) => tag[0] === "d")?.[1];

/** Entries the user owns, from their kind 33462 events (oldest first, so later ones win; `deleted` hides one). */
export async function loadOwnedEntries(ctx: SheetsCtx): Promise<LibraryEntry[]> {
  const signer = await ctx.getSigner();
  const pubkey = await signer.getPublicKey();
  const events = await ctx.runtime.querySync(ctx.relays, { kinds: [SHEET_KINDS.meta], authors: [pubkey], limit: 1000 }, 8000);
  events.sort((a, b) => a.created_at - b.created_at);
  const entries = new Map<string, LibraryEntry>();
  const deleted = new Set<string>();
  for (const event of events) {
    const d = dTag(event);
    if (!d) continue;
    let parsed: SheetMetaPayload | SheetIndexPayload;
    try {
      parsed = JSON.parse(await signer.nip44Decrypt(pubkey, event.content));
    } catch {
      continue; // Not readable with this signer.
    }
    if (d === "index") {
      // The single index event older versions of the app wrote.
      for (const raw of (parsed as SheetIndexPayload).entries ?? []) {
        const entry = normalizeEntry(raw);
        if (entry && !deleted.has(entry.coordinate)) entries.set(entry.coordinate, entry);
      }
      continue;
    }
    const meta = parsed as SheetMetaPayload;
    // The address comes from the entry itself: the tag is a hash (libraryDTag), or the address in older entries.
    const coordinate = (meta.entry as { coordinate?: unknown } | undefined)?.coordinate;
    const key = typeof coordinate === "string" && coordinate ? coordinate : d;
    if (meta.deleted) {
      deleted.add(key);
      entries.delete(key);
      continue;
    }
    const entry = normalizeEntry(meta.entry ?? meta);
    if (entry) {
      entries.set(entry.coordinate, entry);
      deleted.delete(entry.coordinate);
    }
  }
  return [...entries.values()];
}

/** Sheets shared with the user (the newest grant per sheet and sender; revoked grants are skipped). */
export async function loadGrantedEntries(ctx: SheetsCtx): Promise<LibraryEntry[]> {
  const signer = await ctx.getSigner();
  const pubkey = await signer.getPublicKey();
  const events = await ctx.runtime.querySync(ctx.relays, { kinds: [SHEET_KINDS.grant], "#p": [pubkey], limit: 400 }, 8000);
  events.sort((a, b) => b.created_at - a.created_at);
  const latest = new Map<string, Event>();
  for (const event of events) {
    const d = dTag(event);
    if (d && !latest.has(`${event.pubkey}:${d}`)) latest.set(`${event.pubkey}:${d}`, event);
  }
  const entries: LibraryEntry[] = [];
  for (const event of latest.values()) {
    const recipient = event.tags.find((tag) => tag[0] === "p")?.[1];
    if (recipient && recipient !== pubkey) continue;
    try {
      const entry = grantToEntry(event, JSON.parse(await signer.nip44Decrypt(event.pubkey, event.content)) as SheetGrantPayload);
      if (entry) entries.push(entry);
    } catch {
      // Not readable with this signer.
    }
  }
  return entries;
}

/**
 * Collaborative sheets the user was invited to: NIP-59 gift wraps holding an invitation from the owner. The newest
 * invitation per sheet and sender counts; one that ends access (revoked) removes the sheet.
 */
export async function loadInvitedEntries(ctx: SheetsCtx): Promise<LibraryEntry[]> {
  const signer = await ctx.getSigner();
  const pubkey = await signer.getPublicKey();
  const wraps = await ctx.runtime.querySync(ctx.relays, { kinds: [1059], "#p": [pubkey], "#k": [String(KIND_INVITE)], limit: 500 }, 8000);
  const received: ReceivedInvitation[] = [];
  for (const wrap of wraps) {
    const item = await unwrapInvitation(signer, wrap);
    if (item) received.push(item);
  }
  return latestInvitations(received).flatMap((item) => entryFromInvitation(item.invitation, item.sender, item.createdAt) ?? []);
}

/** Everything in the library, newest first. An owned entry wins over an invitation, an invitation over a grant. */
export async function listEntries(ctx: SheetsCtx): Promise<LibraryEntry[]> {
  const [owned, granted, invited] = await Promise.all([loadOwnedEntries(ctx), loadGrantedEntries(ctx), loadInvitedEntries(ctx).catch(() => [])]);
  const byCoordinate = new Map<string, LibraryEntry>();
  for (const entry of granted) byCoordinate.set(entry.coordinate, entry);
  for (const entry of invited) byCoordinate.set(entry.coordinate, entry);
  for (const entry of owned) byCoordinate.set(entry.coordinate, entry);
  return [...byCoordinate.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * The `d` tag of a library entry: a hash of the sheet's address with a key only the entry's holder has, so relays
 * can't list the sheets an account owns (same as the app's lib/libraryTag.ts). Readers take the address from the
 * decrypted entry; entries saved before this are tagged with the address itself.
 */
export function libraryDTag(entry: Pick<LibraryEntry, "coordinate" | "editKey" | "viewKey">): Promise<string> {
  return sha256Hex(new TextEncoder().encode(`formstr-sheets:library:${entry.coordinate}:${entry.editKey ?? entry.viewKey}`));
}

/** Publishes the owner's library entry for a sheet (or its tombstone). Grants are the owner's to keep, not the recipient's. */
export async function saveEntry(ctx: SheetsCtx, entry: LibraryEntry, deleted = false): Promise<Event | null> {
  if (entry.source === "grant") return null;
  const signer = await ctx.getSigner();
  const pubkey = await signer.getPublicKey();
  const payload: SheetMetaPayload = { version: 1, entry, ...(deleted ? { deleted: true } : {}) };
  const d = await libraryDTag(entry);
  const previous = await ctx.runtime.querySync(ctx.relays, { kinds: [SHEET_KINDS.meta], authors: [pubkey], "#d": [d, entry.coordinate], limit: 2 }, 4000);
  const lastAt = previous.reduce((max, event) => Math.max(max, event.created_at), 0);
  const event = await signer.signEvent({
    kind: SHEET_KINDS.meta,
    // Strictly newer than what is there: a replaceable event that ties on created_at may lose to the old one.
    created_at: Math.max(Math.floor(Date.now() / 1000), lastAt + 1),
    tags: [
      ["d", d],
    ],
    content: await signer.nip44Encrypt(pubkey, JSON.stringify(payload)),
  });
  await ctx.runtime.publish(ctx.relays, event);
  return event;
}

/** The user's Blossom servers (BUD-03 kind 10063), minus the ones they unticked for uploads in the app (NIP-78). */
export async function uploadServers(ctx: SheetsCtx): Promise<string[]> {
  if (ctx.servers) return ctx.servers;
  const signer = await ctx.getSigner();
  const pubkey = await signer.getPublicKey();
  const [lists, prefs] = await Promise.all([
    ctx.runtime.querySync(ctx.relays, { kinds: [SHEET_KINDS.blossomServers], authors: [pubkey], limit: 1 }, 5000),
    ctx.runtime.querySync(ctx.relays, { kinds: [SHEET_KINDS.appData], authors: [pubkey], "#d": ["formstr-sheets:upload-prefs"], limit: 1 }, 5000),
  ]);
  const newest = (events: Event[]) => events.sort((a, b) => b.created_at - a.created_at)[0];
  const servers = newest(lists)?.tags.filter((tag) => tag[0] === "server" && tag[1]).map((tag) => tag[1]) ?? [];
  const off = new Set(newest(prefs)?.tags.filter((tag) => tag[0] === "off" && tag[1]).map((tag) => tag[1]) ?? []);
  return servers.filter((url) => !off.has(url));
}
