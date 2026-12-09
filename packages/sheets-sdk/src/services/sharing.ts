// Sharing a sheet: a grant (kind 33461) gives one person the sheet's keys, NIP-44 encrypted to them; a
// link carries the keys in its URL fragment (#nkeys=…), which browsers never send to a server.

import { naddrEncode, decode as nip19Decode } from "nostr-tools/nip19";
import { npubEncode } from "nostr-tools/nip19";

import { APP_URL, CLIENT_TAG, SHARE_HASH_PREFIX, SHEET_KINDS } from "../constants";
import type { SheetsCtx } from "../contracts";
import { decodeNKeys, encodeNKeys } from "../format/nkeys";
import type { LibraryEntry, SheetGrantPayload } from "../types";
import { coordinateFor, isHexKey, saveEntry } from "./library";
import { relaysFor } from "./sheets";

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

/** Gives `pubkey` access to a sheet the signer owns. An editor also gets the edit key. Returns the updated entry. */
export async function shareSheet(ctx: SheetsCtx, entry: LibraryEntry, pubkey: string, role: "viewer" | "editor"): Promise<LibraryEntry> {
  requireOwner(entry);
  if (!isHexKey(pubkey)) throw new Error(`"${pubkey}" is not a hex public key.`);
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
 * Replaces someone's grant with a revoked one. This stops new access only: they may have kept the keys
 * (and a copy of the sheet). To really cut someone off, copy the sheet to a new one with fresh keys.
 */
export async function revokeAccess(ctx: SheetsCtx, entry: LibraryEntry, pubkey: string): Promise<LibraryEntry> {
  requireOwner(entry);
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
  if (mode === "edit" && !entry.editKey) throw new Error(`You can't make an edit link for "${entry.title}": you only hold its view key.`);
  const naddr = naddrEncode({ kind: SHEET_KINDS.sheet, pubkey: entry.editPubkey, identifier: entry.id, relays: (entry.relayHints ?? options.relays ?? []).slice(0, 3) });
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
  const editKey = isHexKey(keys.editKey) ? keys.editKey : undefined;
  const { pubkey, identifier, relays } = decoded.data;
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
