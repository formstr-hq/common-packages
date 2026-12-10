// Copied from the Formstr Sheets app (src/lib/collab/sharing.ts); keep the two the same.
// Sharing a collaborative sheet (docs/collaboration.md): what a link carries, and the library entry an invitation or
// a link stands for. The relay side (roster, invitations, key changes) is in LibraryProvider.

import { coordinateFor } from "../services/library";
import type { CollabKeys, LibraryEntry } from "../types";
import type { Invitation } from "./versions";

const isHexKey = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);

/**
 * The keys a link carries: the current view key, every earlier epoch's key (so versions not yet re-saved under the
 * newest key still open), and for an edit link the link write key. Never the anchor key: that is the owner's alone.
 */
export function linkKeys(entry: LibraryEntry, mode: "view" | "edit"): Record<string, string> {
  const collab = entry.collab as CollabKeys;
  const keys: Record<string, string> = { viewKey: entry.viewKey, epoch: String(collab.epoch) };
  for (const [epoch, key] of Object.entries(collab.viewKeys)) if (Number(epoch) !== collab.epoch) keys[`vk${epoch}`] = key;
  if (mode === "edit") {
    if (!collab.linkWriteKey || collab.mode !== "link") throw new Error("Turn on editing by link first.");
    keys.writeKey = collab.linkWriteKey;
  }
  return keys;
}

export interface ReceivedInvitation {
  invitation: Invitation;
  sender: string;
  createdAt: number;
}

/**
 * The invitation that counts for each sender and sheet: the newest; within the same second, the later epoch (removing
 * someone always moves the sheet to a new epoch, so the news that access ended wins over the invitation before it).
 */
export function latestInvitations<T extends ReceivedInvitation>(items: Iterable<T>): T[] {
  const latest = new Map<string, T>();
  for (const item of items) {
    const key = `${item.sender}:${item.invitation.sheetId}`;
    const known = latest.get(key);
    if (!known || item.createdAt > known.createdAt || (item.createdAt === known.createdAt && (item.invitation.epoch ?? 0) > (known.invitation.epoch ?? 0))) latest.set(key, item);
  }
  return [...latest.values()];
}

/** The entry a collaborative link stands for, or null when the keys are not a collaborative link. */
export function entryFromLinkKeys(keys: Record<string, string>, at: { id: string; anchor: string; relays?: string[] }): LibraryEntry | null {
  if (!keys.epoch || !isHexKey(keys.viewKey)) return null;
  const epoch = Number(keys.epoch);
  if (!Number.isInteger(epoch) || epoch < 1) return null;
  const viewKeys: Record<string, string> = { [epoch]: keys.viewKey };
  for (const [name, value] of Object.entries(keys)) if (/^vk\d+$/.test(name) && isHexKey(value)) viewKeys[name.slice(2)] = value;
  const writeKey = isHexKey(keys.writeKey) ? keys.writeKey : undefined;
  return {
    id: at.id,
    coordinate: coordinateFor(at.anchor, at.id),
    editPubkey: at.anchor,
    viewKey: keys.viewKey,
    title: "Shared spreadsheet",
    role: writeKey ? "editor" : "viewer",
    ownerPubkey: "",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sharedWith: [],
    relayHints: at.relays,
    source: "link",
    collab: { epoch, viewKeys, ...(writeKey ? { linkWriteKey: writeKey, mode: "link" as const } : {}) },
  };
}

/** The library entry an invitation gives its recipient (null for a revoked one, or one not sent by the owner it names). */
export function entryFromInvitation(invitation: Invitation, sender: string, receivedAt: number): LibraryEntry | null {
  if (invitation.revoked || sender !== invitation.ownerPubkey) return null;
  if (!isHexKey(invitation.anchor) || typeof invitation.sheetId !== "string") return null;
  const viewKey = invitation.viewKeys?.[invitation.epoch];
  if (!isHexKey(viewKey)) return null;
  const viewKeys: Record<string, string> = {};
  for (const [epoch, key] of Object.entries(invitation.viewKeys)) if (isHexKey(key)) viewKeys[epoch] = key;
  return {
    id: invitation.sheetId,
    coordinate: coordinateFor(invitation.anchor, invitation.sheetId),
    editPubkey: invitation.anchor,
    viewKey,
    title: invitation.title || "Shared spreadsheet",
    role: invitation.role === "editor" ? "editor" : "viewer",
    ownerPubkey: invitation.ownerPubkey,
    ownerName: invitation.ownerName,
    createdAt: receivedAt * 1000,
    updatedAt: receivedAt * 1000,
    sharedWith: [],
    color: invitation.color,
    relayHints: invitation.relays,
    source: "grant",
    collab: { epoch: invitation.epoch, viewKeys },
  };
}
