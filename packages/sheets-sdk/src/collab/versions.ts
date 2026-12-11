// Copied from the Formstr Sheets app (src/lib/collab/versions.ts); keep the two the same.
// Versions, roster, attestations and invitations on relays (docs/collaboration.md, "Events").
//
// Each writer publishes their own version (kind 33460) of a collaborative sheet, signed by the owner's anchor key
// or by their own per-sheet author key. The owner's roster (kind 33463) says who may write. An attestation, kept
// inside the encrypted version, ties an author key to a person (or to the edit link) without telling relays who.

import { finalizeEvent, generateSecretKey, getPublicKey, nip44, verifyEvent, type Event, type EventTemplate } from "nostr-tools";
import { bytesToHex, hexToBytes } from "nostr-tools/utils";
import { KIND_SHEET } from "../constants";
import { decryptWithSecret, encryptWithSecret } from "../format/sheetEvent";
import { ROOT_VERSION_COLLAB, isSheetRootV2, serializeRoot, type SheetRootV2 } from "../format/root";

export const KIND_ROSTER = 33463;
/** An attestation: never published on its own; it rides inside versions and live events. */
export const KIND_ATTESTATION = 27460;
/** Live changes and presence (ephemeral). */
export const KIND_LIVE = 21460;
/** The rumor kind inside an invitation gift wrap (and its `k` tag). */
export const KIND_INVITE = 33461;

export type CollabMode = "invited" | "link";

export interface RosterMember {
  pubkey: string;
  role: "editor" | "viewer";
}

export interface Roster {
  v: 1;
  epoch: number;
  mode: CollabMode;
  members: RosterMember[];
  /** Public key of the link write key, when anyone with the edit link may write. */
  linkWriter?: string;
}

/** The keys a person holds for a collaborative sheet. */
export interface SheetKeys {
  sheetId: string;
  /** The anchor (the sheet's edit key) public key: the sheet's address. */
  anchor: string;
  /** View keys by epoch. */
  viewKeys: Record<number, string>;
}

/** Something that signs as a person (their account): NIP-07/46/55 or a local key. */
export interface PersonSigner {
  getPublicKey(): Promise<string>;
  signEvent(event: EventTemplate): Promise<Event>;
  nip44Encrypt?(pubkey: string, plaintext: string): Promise<string>;
  nip44Decrypt?(pubkey: string, ciphertext: string): Promise<string>;
}

export const coordinateOf = (anchor: string, sheetId: string) => `${KIND_SHEET}:${anchor}:${sheetId}`;
const nowSeconds = () => Math.floor(Date.now() / 1000);
/** Now, moved back by a random amount of up to two days. */
const blurredNow = () => nowSeconds() - Math.floor(Math.random() * 2 * 24 * 60 * 60);
const tagValue = (event: Pick<Event, "tags">, name: string) => event.tags.find((tag) => tag[0] === name)?.[1];

/** A fresh per-sheet author key (hex secret). */
export function newAuthorKey(): string {
  return bytesToHex(generateSecretKey());
}

export function publicKeyOf(secretHex: string): string {
  return getPublicKey(hexToBytes(secretHex));
}

// ---- attestations ----------------------------------------------------------------------------------------------------

const attestationTemplate = (sheetId: string, author: string): EventTemplate => ({
  kind: KIND_ATTESTATION,
  created_at: nowSeconds(),
  tags: [["d", `${sheetId}:${author}`]],
  content: "",
});

/** A person vouches for their author key (one signer prompt per sheet; cache the result). */
export function attestAsPerson(signer: PersonSigner, sheetId: string, author: string): Promise<Event> {
  return signer.signEvent(attestationTemplate(sheetId, author));
}

/** The edit link vouches for an author key (no prompt: the link carries the write key). */
export function attestWithLink(linkWriteKey: string, sheetId: string, author: string): Event {
  return finalizeEvent(attestationTemplate(sheetId, author), hexToBytes(linkWriteKey));
}

/** Who vouched for `author` on this sheet (a person's or the link's public key), or null when it does not check out. */
export function attestedBy(attestation: unknown, sheetId: string, author: string): string | null {
  if (!attestation || typeof attestation !== "object") return null;
  const event = attestation as Event;
  try {
    if (event.kind !== KIND_ATTESTATION || tagValue(event, "d") !== `${sheetId}:${author}` || !verifyEvent(event)) return null;
  } catch {
    return null;
  }
  return event.pubkey;
}

// ---- versions --------------------------------------------------------------------------------------------------------

export interface Version {
  event: Event;
  /** The version's author key (the event's pubkey). */
  author: string;
  epoch: number;
  root: SheetRootV2;
  /** Who vouched for the author key (person or link), when the version carries an attestation. */
  attestedBy: string | null;
}

/** A writer's version of the sheet, encrypted with the epoch's view key and signed by `secret` (anchor or author key). */
export function buildVersionEvent(params: {
  keys: SheetKeys;
  epoch: number;
  root: SheetRootV2;
  secret: string;
  attestation?: Event;
  createdAt?: number;
}): Event {
  const root: SheetRootV2 & { author?: Event } = { ...params.root, v: ROOT_VERSION_COLLAB, refs: "id" };
  if (params.attestation) root.author = params.attestation;
  const template: EventTemplate = {
    kind: KIND_SHEET,
    created_at: params.createdAt ?? nowSeconds(),
    tags: [
      ["d", params.keys.sheetId],
      ["a", coordinateOf(params.keys.anchor, params.keys.sheetId)],
      ["v", String(ROOT_VERSION_COLLAB)],
    ],
    content: encryptWithSecret(serializeRoot(root), params.keys.viewKeys[params.epoch]),
  };
  return finalizeEvent(template, hexToBytes(params.secret));
}

/** Reads a version event; null when no key we hold opens it or it is not a sheet. */
export function readVersion(event: Event, keys: SheetKeys): Version | null {
  if (event.kind !== KIND_SHEET || tagValue(event, "d") !== keys.sheetId) return null;
  // Versions from before the epoch stopped being a tag (it showed relays when someone was removed) name theirs.
  const hinted = Number(tagValue(event, "epoch") ?? "0");
  const epochs = [hinted, ...Object.keys(keys.viewKeys).map(Number).filter((e) => e !== hinted)].filter((e) => keys.viewKeys[e]);
  for (const epoch of epochs) {
    try {
      const parsed = JSON.parse(decryptWithSecret(event.content, keys.viewKeys[epoch])) as SheetRootV2 & { author?: unknown };
      if (!isSheetRootV2(parsed)) return null;
      const { author: attestation, ...root } = parsed;
      return { event, author: event.pubkey, epoch, root: root as SheetRootV2, attestedBy: attestedBy(attestation, keys.sheetId, event.pubkey) };
    } catch {
      // Not this epoch's key.
    }
  }
  return null;
}

/**
 * Is this version one of the sheet's? The owner's (anchor-signed) always is. With a roster: a version vouched for by an
 * editor, or by the edit link when the roster allows link writers. Without a roster the sheet has one writer.
 */
export function accepted(version: Version, roster: Roster | null, anchor: string): boolean {
  if (version.author === anchor) return true;
  if (!roster || !version.attestedBy) return false;
  if (roster.members.some((member) => member.role === "editor" && member.pubkey === version.attestedBy)) return true;
  return roster.mode === "link" && !!roster.linkWriter && roster.linkWriter === version.attestedBy;
}

/** The newest accepted version per author (NIP-01: newest created_at, then lowest id). */
export function latestAccepted(events: Event[], keys: SheetKeys, roster: Roster | null): Version[] {
  const best = new Map<string, Version>();
  for (const event of events) {
    const version = readVersion(event, keys);
    if (!version || !accepted(version, roster, keys.anchor)) continue;
    const known = best.get(version.author);
    if (!known || event.created_at > known.event.created_at || (event.created_at === known.event.created_at && event.id < known.event.id)) best.set(version.author, version);
  }
  return [...best.values()];
}

// ---- roster ----------------------------------------------------------------------------------------------------------

export function buildRosterEvent(params: { keys: SheetKeys; roster: Roster; anchorSecret: string; createdAt?: number }): Event {
  return finalizeEvent(
    {
      kind: KIND_ROSTER,
      created_at: params.createdAt ?? nowSeconds(),
      tags: [["d", params.keys.sheetId]],
      content: encryptWithSecret(JSON.stringify(params.roster), params.keys.viewKeys[params.roster.epoch]),
    },
    hexToBytes(params.anchorSecret),
  );
}

/** The roster to use: anchor-signed, readable with a key we hold, greatest epoch, then newest. Null when there is none. */
export function currentRoster(events: Event[], keys: SheetKeys): { roster: Roster; event: Event } | null {
  let best: { roster: Roster; event: Event } | null = null;
  for (const event of events) {
    if (event.kind !== KIND_ROSTER || event.pubkey !== keys.anchor || tagValue(event, "d") !== keys.sheetId) continue;
    for (const key of Object.values(keys.viewKeys)) {
      try {
        const roster = JSON.parse(decryptWithSecret(event.content, key)) as Roster;
        if (roster.v !== 1 || !Array.isArray(roster.members) || keys.viewKeys[roster.epoch] !== key) continue;
        if (!best || roster.epoch > best.roster.epoch || (roster.epoch === best.roster.epoch && event.created_at > best.event.created_at)) best = { roster, event };
        break;
      } catch {
        // Another epoch's key.
      }
    }
  }
  return best;
}

/** Was there a roster we could not read? Then a newer epoch exists that we hold no key for: we were removed. */
export function lockedOut(events: Event[], keys: SheetKeys): boolean {
  const readable = currentRoster(events, keys);
  return events.some((event) => event.kind === KIND_ROSTER && event.pubkey === keys.anchor && (!readable || event.created_at > readable.event.created_at) && !currentRoster([event], keys));
}

// ---- invitations (NIP-59 gift wraps) ---------------------------------------------------------------------------------

export interface Invitation {
  sheetId: string;
  anchor: string;
  viewKeys: Record<number, string>;
  epoch: number;
  role: "editor" | "viewer";
  title: string;
  ownerPubkey: string;
  ownerName?: string;
  relays?: string[];
  color?: string;
  /** Set on the invitation that removes someone: their access ended. */
  revoked?: boolean;
}

/** Seals an invitation to `recipient` (NIP-59): relays see only a throwaway key and the recipient. */
export async function wrapInvitation(signer: PersonSigner, recipient: string, invitation: Invitation): Promise<Event> {
  if (!signer.nip44Encrypt) throw new Error("Your signer can't encrypt (NIP-44), so it can't send invitations.");
  const sender = await signer.getPublicKey();
  const rumor = { kind: KIND_INVITE, created_at: nowSeconds(), tags: [["d", `${invitation.sheetId}:${recipient}`]], content: JSON.stringify(invitation), pubkey: sender };
  // The seal and the wrap carry a time up to two days in the past (NIP-59), so relays can't tell when the owner
  // shared the sheet; the true time stays inside, on the rumor.
  const seal = await signer.signEvent({ kind: 13, created_at: blurredNow(), tags: [], content: await signer.nip44Encrypt(recipient, JSON.stringify(rumor)) });
  const ephemeral = generateSecretKey();
  const key = nip44.v2.utils.getConversationKey(ephemeral, recipient);
  return finalizeEvent(
    { kind: 1059, created_at: blurredNow(), tags: [["p", recipient], ["k", String(KIND_INVITE)]], content: nip44.v2.encrypt(JSON.stringify(seal), key) },
    ephemeral,
  );
}

/** Opens an invitation wrapped to us; null when it is not one, or the seal does not match the rumor's sender. */
export async function unwrapInvitation(signer: PersonSigner, wrap: Event): Promise<{ invitation: Invitation; sender: string; createdAt: number } | null> {
  if (!signer.nip44Decrypt || wrap.kind !== 1059) return null;
  try {
    const seal = JSON.parse(await signer.nip44Decrypt(wrap.pubkey, wrap.content)) as Event;
    if (seal.kind !== 13 || !verifyEvent(seal)) return null;
    const rumor = JSON.parse(await signer.nip44Decrypt(seal.pubkey, seal.content)) as { kind: number; pubkey: string; created_at: number; content: string };
    // The seal's signer is the sender; a rumor claiming someone else is forged.
    if (rumor.kind !== KIND_INVITE || rumor.pubkey !== seal.pubkey) return null;
    return { invitation: JSON.parse(rumor.content) as Invitation, sender: seal.pubkey, createdAt: rumor.created_at };
  } catch {
    return null;
  }
}
