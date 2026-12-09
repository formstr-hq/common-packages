// Reading and writing whole sheets. A sheet is loaded into memory, changed, and saved as a new version
// of its kind 33460 event. Chunks whose content did not change are not uploaded again.
//
// Concurrency: a save replaces the sheet. Two writers who load the same version and both save keep only
// the later save (the app behaves the same way for sheets opened in its editor).

import type { Event } from "nostr-tools";
import type { FileSigner } from "@formstr/drive-sdk";

import { SHEET_KINDS } from "../constants";
import { ReadOnlySheetError, SheetNotFoundError, type SheetsCtx } from "../contracts";
import { recalculate } from "../cells";
import { editKeySigner, sanitizeServers } from "../format/blossom";
import { OPEN_MAX_BYTES, OPEN_MAX_CELLS, type SheetRootV2 } from "../format/root";
import { randomId } from "../format/random";
import { buildSheetDeletionEvent, buildSheetEvent, decodeSheetEvent, generateDocKeys, storedBytesOf, type TabMemory } from "../format/sheetEvent";
import type { WorkbookDocument } from "../format/workbook";
import type { LibraryEntry } from "../types";
import { coordinateFor, saveEntry, uploadServers } from "./library";

export interface OpenedSheet {
  entry: LibraryEntry;
  doc: WorkbookDocument;
  /** The version that was read. Null for a sheet with no version on the relays yet. */
  event: Event | null;
  /** The decrypted root, when the sheet is stored on Blossom (every sheet saved since v2). */
  root: SheetRootV2 | null;
}

export interface OpenOptions {
  /** Refuse sheets bigger than this before downloading their chunks. Defaults to the app editor's limits (1M cells / 12 MB). */
  limits?: { maxCells: number; maxBytes: number } | false;
}

export function relaysFor(ctx: SheetsCtx, entry: Pick<LibraryEntry, "relayHints">): string[] {
  return [...new Set([...ctx.relays, ...(entry.relayHints ?? [])])];
}

function reuseFor(ctx: SheetsCtx, coordinate: string): Map<string, TabMemory> {
  let map = ctx.reuse.get(coordinate);
  if (!map) {
    map = new Map();
    ctx.reuse.set(coordinate, map);
  }
  return map;
}

/** The newest version of a sheet's event, or null. */
export async function fetchSheetEvent(ctx: SheetsCtx, entry: Pick<LibraryEntry, "id" | "editPubkey" | "relayHints">): Promise<Event | null> {
  const events = await ctx.runtime.querySync(relaysFor(ctx, entry), { kinds: [SHEET_KINDS.sheet], authors: [entry.editPubkey], "#d": [entry.id], limit: 5 }, 7000);
  // Newest wins; NIP-01 breaks a tie by the lowest id.
  events.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
  return events[0] ?? null;
}

/** Downloads and decrypts a sheet. Needs no signer: the entry carries the sheet's keys. */
export async function openSheet(ctx: SheetsCtx, entry: LibraryEntry, options: OpenOptions = {}): Promise<OpenedSheet> {
  const event = await fetchSheetEvent(ctx, entry);
  if (!event) throw new SheetNotFoundError(entry.coordinate);
  const limits = options.limits === false ? undefined : (options.limits ?? { maxCells: OPEN_MAX_CELLS, maxBytes: OPEN_MAX_BYTES });
  const { doc, root } = await decodeSheetEvent(event, entry.viewKey, {
    fallbackTitle: entry.title,
    servers: ctx.servers,
    reuse: reuseFor(ctx, entry.coordinate),
    env: { fetch: ctx.fetch },
    limits,
  });
  return { entry: { ...entry, lastEventAt: event.created_at * 1000, lastEventId: event.id, ...(root ? { storedBytes: storedBytesOf(root) } : {}) }, doc, event, root };
}

/** The user's signer, as the upload authorization signer Blossom needs. */
async function accountUploadSigner(ctx: SheetsCtx): Promise<FileSigner | undefined> {
  if (!ctx.hasSigner) return undefined;
  const signer = await ctx.getSigner();
  return { getPublicKey: () => signer.getPublicKey(), signEvent: (template) => signer.signEvent(template) };
}

/**
 * Saves `doc` as the sheet's next version: formulas are recalculated, changed chunks uploaded, and the new
 * event published. Returns the updated entry. The owner's library entry is refreshed too (best effort).
 */
export async function saveSheet(ctx: SheetsCtx, opened: Pick<OpenedSheet, "entry" | "doc" | "root" | "event">): Promise<{ entry: LibraryEntry; event: Event }> {
  const { entry, doc } = opened;
  if (!entry.editKey) throw new ReadOnlySheetError(entry.title);
  recalculate(doc);
  doc.updatedAt = Date.now();
  // Upload to the user's servers; someone without any (a share link) uploads to where the sheet already lives.
  const own = ctx.hasSigner ? await uploadServers(ctx) : (ctx.servers ?? []);
  const servers = sanitizeServers(own.length > 0 ? own : (opened.root?.servers ?? []));
  const accountSigner = await accountUploadSigner(ctx);
  const previousAt = opened.event?.created_at ?? Math.floor((entry.lastEventAt ?? 0) / 1000);
  const { event, root } = await buildSheetEvent({
    sheetId: entry.id,
    document: doc,
    viewKey: entry.viewKey,
    editKey: entry.editKey,
    // Strictly newer than the version it replaces.
    createdAt: Math.max(Math.floor(Date.now() / 1000), previousAt + 1),
    blossom: {
      servers,
      replicas: servers.length,
      // Servers such as blossom.formstr.app only take known accounts, so the account signs when there is one;
      // the sheet's own edit key is the fallback (and the only key a share-link editor has).
      signer: accountSigner ?? editKeySigner(entry.editKey),
      fallbackSigner: accountSigner ? editKeySigner(entry.editKey) : undefined,
      reuse: reuseFor(ctx, entry.coordinate),
      env: { fetch: ctx.fetch },
    },
  });
  await ctx.runtime.publish(relaysFor(ctx, entry), event);
  const updated: LibraryEntry = {
    ...entry,
    title: doc.title,
    updatedAt: doc.updatedAt,
    lastEventAt: event.created_at * 1000,
    lastEventId: event.id,
    storedBytes: storedBytesOf(root),
  };
  if (entry.role === "owner" && ctx.hasSigner) await saveEntry(ctx, updated).catch(() => undefined);
  return { entry: updated, event };
}

/** Creates a sheet owned by the signer: new keys, the first version on Blossom and the relays, and a library entry. */
export async function createSheet(ctx: SheetsCtx, doc: WorkbookDocument, options: { color?: string; template?: string } = {}): Promise<LibraryEntry> {
  const signer = await ctx.getSigner();
  const pubkey = await signer.getPublicKey();
  const keys = generateDocKeys();
  const id = randomId(12);
  const entry: LibraryEntry = {
    id,
    coordinate: coordinateFor(keys.editPubkey, id),
    editPubkey: keys.editPubkey,
    viewKey: keys.viewKey,
    editKey: keys.editKey,
    title: doc.title,
    role: "owner",
    ownerPubkey: pubkey,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    sharedWith: [],
    template: options.template ?? "sdk",
    color: options.color ?? "#10B981",
    relayHints: ctx.relays.slice(0, 3),
    source: "owned",
  };
  const saved = await saveSheet(ctx, { entry, doc, root: null, event: null });
  await saveEntry(ctx, saved.entry);
  return saved.entry;
}

/**
 * Deletes a sheet the signer owns: a NIP-09 deletion of the sheet event (signed with its edit key) and a
 * tombstone for the library entry. Its Blossom blobs are left for the servers to expire. People it was shared
 * with may still hold a copy.
 */
export async function deleteSheet(ctx: SheetsCtx, entry: LibraryEntry): Promise<void> {
  if (entry.role !== "owner" || !entry.editKey) throw new Error(`Only the owner can delete "${entry.title}".`);
  const deletion = buildSheetDeletionEvent({ sheetId: entry.id, editKey: entry.editKey, eventId: entry.lastEventId });
  await ctx.runtime.publish(relaysFor(ctx, entry), deletion);
  await saveEntry(ctx, entry, true);
}
