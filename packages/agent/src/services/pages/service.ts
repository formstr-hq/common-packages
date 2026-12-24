import {
  signerManager,
  nostrRuntime,
  relayManager,
  nip44SelfEncrypt,
  nip44SelfDecrypt,
  encodeNKeys,
  decodeNKeys,
} from "@formstr/core";
import type { EventTemplate, Event, Filter } from "nostr-tools";
import { finalizeEvent, nip19 } from "nostr-tools";

import {
  DOCUMENT_KINDS,
  PAGES_KINDS,
  upgradedDocumentAddress,
  type DocMetadata,
  type PageDocument,
  type PageSummary,
  type ShareResult,
  type SharedPageEntry,
} from "./types";
import { generateViewKey, encryptWithViewKey, decryptWithViewKey, hexToBytes, pubkeyFromHex } from "./viewKey";
import {
  documentTitle,
  markdownToRichDocument,
  parseDocumentContent,
  richDocumentToMarkdown,
  type PMNode,
  type RichStorageState,
} from "./richDocument";
import { prepareRichDocumentForStorage, resolveRichDocument } from "./bodyStorage";
import {
  authorSet,
  collabRoom,
  contentTags,
  decodeRosterEvent,
  isOpenRoster,
  parseRosterPayload,
  parseRootAddress,
  rosterDTag,
  rootAddress,
  selectTip,
  type DocMember,
  type DocMode,
  type DocRoster,
} from "./sharedDoc";

const RELAYS = () => relayManager.getRelaysForModule("pages");

// ── Save / Update ───────────────────────────────────────

export interface SavePageParams {
  /** Markdown body. Ignored when `doc` is given. */
  content: string;
  /** Rich body to store as-is (rich documents only). */
  doc?: PMNode;
  existingId?: string;
  /** When set, encrypt under this viewKey (shared doc) instead of owner self. */
  viewKey?: string;
  /** When set, sign the event with this key (recipient-editable shared doc). */
  editKey?: string;
  /** Blossom servers for chunked bodies (large rich documents). */
  blossomServers?: string[];
  /** Document kind when it can't be discovered (defaults: existing kind, else rich). */
  kind?: number;
}

/**
 * Create or update a document. New documents are rich (kind 33458). An existing
 * document keeps its kind, except a personal (never shared) legacy page, which
 * is upgraded to the rich kind on save exactly as the app does: same author and
 * d-tag, metadata moved over, legacy event retired with a NIP-09 deletion.
 */
export async function savePage(params: SavePageParams): Promise<PageDocument> {
  const signer = await signerManager.getSigner();
  const dTag = params.existingId ?? randomId(6);
  const author = params.editKey ? pubkeyFromHex(params.editKey) : await signer.getPublicKey();
  const existing = params.existingId ? await fetchNewestDocumentEvent(author, dTag) : null;
  // A shared doc's current version may be another author's: it decides the
  // kind for a first-time editor and is the body whose extra nodes we keep.
  const tip =
    params.existingId && params.viewKey ? await fetchRoomTip(dTag, params.viewKey) : null;
  const current = tip ?? existing;

  let kind: number = existing?.kind ?? tip?.kind ?? params.kind ?? PAGES_KINDS.richDocument;
  let upgradeFrom: string | null = null;
  if (kind === PAGES_KINDS.document && !params.viewKey && !params.editKey) {
    const legacyAddress = `${PAGES_KINDS.document}:${author}:${dTag}`;
    const meta = await fetchDocMetadata(legacyAddress).catch(() => undefined);
    // Shared pages keep their kind so recipients' links keep working.
    if (!meta?.viewKey && !meta?.editKey && !meta?.sharedAs) {
      kind = PAGES_KINDS.richDocument;
      upgradeFrom = legacyAddress;
    }
  }

  const previous =
    current && current.kind === PAGES_KINDS.richDocument
      ? await readRichBody(current.content, params.viewKey)
      : undefined;
  const body = await encodeBody(kind, params, previous);

  // Owner self-encryption for personal docs; viewKey self-conversation for shared
  // ones — exactly the standalone's encryptContent(content, viewKey?).
  const encrypted = params.viewKey
    ? await encryptWithViewKey(params.viewKey, body.content)
    : await nip44SelfEncrypt(signer, body.content);

  // No plaintext title tag (the standalone keeps the doc fully private; the
  // title is the decrypted first line).
  const template: EventTemplate = {
    kind,
    // Relays drop a replaceable event that is not strictly newer than the one
    // it replaces, and created_at has 1s granularity.
    created_at:
      existing?.kind === kind
        ? Math.max(Math.floor(Date.now() / 1000), existing.created_at + 1)
        : Math.floor(Date.now() / 1000),
    // Shared docs add `["a", room]` (v2); personal docs keep the bare `d` tag.
    tags: contentTags(dTag, params.viewKey),
    content: encrypted,
  };

  const signed: Event = params.editKey
    ? finalizeEvent(template, hexToBytes(params.editKey))
    : await signer.signEvent(template);

  await nostrRuntime.publish(RELAYS(), signed);

  const address = `${kind}:${signed.pubkey}:${dTag}`;
  if (upgradeFrom) await retireLegacyDocument(upgradeFrom, address);

  return {
    id: dTag,
    address,
    kind,
    title: body.title,
    content: body.markdown,
    ...(body.doc ? { doc: body.doc } : {}),
    ...(body.storage ? { storage: body.storage } : {}),
    pubkey: signed.pubkey,
    createdAt: signed.created_at,
    isEncrypted: true,
    viewKey: params.viewKey,
    editKey: params.editKey,
    event: signed,
  };
}

interface EncodedBody {
  /** Plaintext event content (before NIP-44). */
  content: string;
  markdown: string;
  title: string;
  doc?: PMNode;
  storage?: RichStorageState;
}

interface RichBody extends RichStorageState {
  doc?: PMNode;
}

/**
 * Encode a body for `kind`. Rich bodies are built from Markdown with the
 * previous version's non-Markdown nodes (headers/footers, Word blocks) carried
 * over, and keep their chunk manifest, Blossom key and DOCX source.
 */
async function encodeBody(
  kind: number,
  input: { content: string; doc?: PMNode; blossomServers?: string[] },
  previous?: RichBody,
): Promise<EncodedBody> {
  if (kind !== PAGES_KINDS.richDocument) {
    const markdown = input.doc ? richDocumentToMarkdown(input.doc) : input.content;
    return { content: markdown, markdown, title: extractTitle(markdown) };
  }
  const doc = input.doc ?? markdownToRichDocument(input.content, { previous: previous?.doc });
  const prepared = await prepareRichDocumentForStorage(doc, {
    ooxml: previous?.ooxml,
    previous: previous?.bodyManifest,
    blossomKey: previous?.blossomKey,
    servers: input.blossomServers,
  });
  const storage: RichStorageState = {
    ...(prepared.bodyManifest ? { bodyManifest: prepared.bodyManifest } : {}),
    ...(prepared.blossomKey ? { blossomKey: prepared.blossomKey } : {}),
    ...(previous?.ooxml ? { ooxml: previous.ooxml } : {}),
  };
  return {
    content: prepared.content,
    markdown: richDocumentToMarkdown(doc),
    title: documentTitle(prepared.content) || "Untitled",
    doc,
    ...(Object.keys(storage).length > 0 ? { storage } : {}),
  };
}

/**
 * Decrypt and resolve the current rich body of a document event. Throws when a
 * chunked body cannot be fetched: saving without it would drop the content
 * Markdown cannot carry. Returns undefined when the event is not readable.
 */
async function readRichBody(ciphertext: string, viewKey?: string): Promise<RichBody | undefined> {
  let plaintext: string;
  try {
    plaintext = viewKey
      ? await decryptWithViewKey(viewKey, ciphertext)
      : await nip44SelfDecrypt(await signerManager.getSigner(), ciphertext);
  } catch {
    return undefined;
  }
  const parsed = await resolveRichDocument(plaintext);
  if (parsed.kind !== "rich") return undefined;
  return {
    doc: parsed.doc,
    bodyManifest: parsed.bodyManifest,
    blossomKey: parsed.blossomKey,
    ooxml: parsed.ooxml,
  };
}

/** Decode decrypted event content of either kind into the page fields. */
async function decodeBody(plaintext: string): Promise<Pick<PageDocument, "title" | "content" | "doc" | "storage">> {
  const parsed = await resolveRichDocument(plaintext);
  if (parsed.kind !== "rich") return { title: extractTitle(parsed.markdown), content: parsed.markdown };
  const storage: RichStorageState = {
    ...(parsed.bodyManifest ? { bodyManifest: parsed.bodyManifest } : {}),
    ...(parsed.blossomKey ? { blossomKey: parsed.blossomKey } : {}),
    ...(parsed.ooxml ? { ooxml: parsed.ooxml } : {}),
  };
  return {
    title: documentTitle(plaintext) || "Untitled",
    content: parsed.doc ? richDocumentToMarkdown(parsed.doc) : "",
    ...(parsed.doc ? { doc: parsed.doc } : {}),
    ...(Object.keys(storage).length > 0 ? { storage } : {}),
  };
}

/** Title of decrypted content of either kind, without fetching chunked bodies. */
function titleOf(plaintext: string): string {
  const parsed = parseDocumentContent(plaintext);
  return parsed.kind === "rich" ? documentTitle(plaintext) || "Untitled" : extractTitle(parsed.markdown);
}

/** Newest content event at `author`/`d`, preferring the rich kind (an upgraded copy). */
async function fetchNewestDocumentEvent(author: string, d: string): Promise<Event | null> {
  const events = await nostrRuntime.querySync(RELAYS(), {
    kinds: [...DOCUMENT_KINDS],
    authors: [author],
    "#d": [d],
  } as Filter);
  return preferredDocumentEvent(events);
}

/**
 * Newest version of a shared doc across all authors, found by its room tag.
 * The room is public, so only events that decrypt with the viewKey count.
 */
async function fetchRoomTip(d: string, viewKey: string): Promise<Event | null> {
  const events = await nostrRuntime.querySync(RELAYS(), {
    kinds: [...DOCUMENT_KINDS],
    "#d": [d],
    "#a": [collabRoom(viewKey)],
  } as Filter);
  const readable: Event[] = [];
  for (const event of events) {
    if (await decryptsWithViewKey(event, viewKey)) readable.push(event);
  }
  return selectTip(readable);
}

function preferredDocumentEvent(events: Event[]): Event | null {
  const newest = (kind: number) =>
    events
      .filter((e) => e.kind === kind)
      .reduce<Event | null>((a, b) => (!a || b.created_at > a.created_at ? b : a), null);
  return newest(PAGES_KINDS.richDocument) ?? newest(PAGES_KINDS.document);
}

/**
 * After an upgrade: move the legacy page's metadata (title, tags, layout) to the
 * rich address in one write, then delete the legacy event. Best effort — the
 * rich copy is already saved, and lists hide a legacy page once it exists.
 */
async function retireLegacyDocument(legacyAddress: string, richAddress: string): Promise<void> {
  try {
    const meta = await fetchDocMetadata(legacyAddress);
    if (meta) await saveDocMetadata(richAddress, meta);
  } catch {
    /* metadata stays on the legacy address */
  }
  try {
    await deletePage(legacyAddress);
  } catch {
    /* the rich copy still supersedes it */
  }
}

// ── Fetch ───────────────────────────────────────────────

export async function fetchMyPages(viewKeys?: Map<string, string>): Promise<PageSummary[]> {
  const signer = await signerManager.getSigner();
  const pubkey = await signer.getPublicKey();
  const relays = RELAYS();

  const events = await nostrRuntime.querySync(relays, {
    kinds: [...DOCUMENT_KINDS],
    authors: [pubkey],
  } as Filter);

  const deletions = await fetchDeletions(relays, [pubkey]);
  const metadata = await fetchAllDocMetadata().catch(() => new Map<string, DocMetadata>());

  // Newest-wins per address, drop deleted.
  const newest = new Map<string, Event>();
  for (const ev of events) {
    if (isPageDeleted(ev, deletions)) continue;
    const dTag = ev.tags.find((t) => t[0] === "d")?.[1] ?? "";
    const address = `${ev.kind}:${ev.pubkey}:${dTag}`;
    const prev = newest.get(address);
    if (!prev || ev.created_at > prev.created_at) newest.set(address, ev);
  }
  // An upgraded legacy page is superseded by its rich copy, even if a relay
  // still serves the legacy event after the deletion request.
  for (const address of [...newest.keys()]) {
    const upgraded = upgradedDocumentAddress(address);
    if (upgraded && newest.has(upgraded)) newest.delete(address);
  }

  const summaries: PageSummary[] = [];
  for (const [address, ev] of newest) {
    const dTag = ev.tags.find((t) => t[0] === "d")?.[1] ?? "";
    const meta = metadata.get(address);
    const viewKey = meta?.viewKey ?? viewKeys?.get(address);
    // Custom title (rename) wins; else owner self-decrypt; else fall back to a known
    // viewKey (docs the owner has shared are re-encrypted under the viewKey, so
    // owner self-decrypt no longer works).
    let title = meta?.title || `Document ${dTag}`;
    if (!meta?.title) {
      try {
        title = titleOf(await nip44SelfDecrypt(signer, ev.content));
      } catch {
        if (viewKey) {
          try {
            title = titleOf(await decryptWithViewKey(viewKey, ev.content));
          } catch {
            /* keep fallback title */
          }
        }
      }
    }
    summaries.push({
      id: dTag,
      address,
      kind: ev.kind,
      title,
      pubkey: ev.pubkey,
      createdAt: ev.created_at,
      isEncrypted: ev.content.length > 0,
      viewKey,
      ...(Array.isArray(meta?.tags) && meta.tags.length > 0 ? { tags: meta.tags } : {}),
      ...(meta?.sharedAs ? { sharedAs: meta.sharedAs } : {}),
    });
  }
  return summaries;
}

/**
 * Fetch and decrypt one document. `kind` pins the document kind; without it
 * both kinds are read and the rich one wins (a personal legacy page that was
 * upgraded lives at the rich kind with the same author and d-tag). Rich bodies
 * are returned as Markdown in `content` and as ProseMirror JSON in `doc`.
 */
export async function fetchPage(
  pubkey: string,
  docId: string,
  viewKey?: string,
  kind?: number,
): Promise<PageDocument | null> {
  const relays = RELAYS();
  const kinds = kind ? [kind] : [...DOCUMENT_KINDS];

  // v2 group document: a viewKey means resolve the tip across every authorized
  // author's slot (roster + mode), not just one author's newest event.
  if (viewKey) {
    const tip = await resolveContentTip(pubkey, docId, viewKey, relays, kinds);
    if (tip) {
      let plaintext: string | null = null;
      try {
        plaintext = await decryptWithViewKey(viewKey, tip.content);
      } catch {
        /* return ciphertext if the viewKey is wrong */
      }
      return {
        id: docId,
        address: rootAddress(pubkey, docId, tip.kind),
        kind: tip.kind,
        ...(plaintext !== null
          ? await decodeBody(plaintext)
          : { title: `Document ${docId}`, content: tip.content }),
        pubkey: tip.pubkey,
        createdAt: tip.created_at,
        isEncrypted: plaintext === null,
        viewKey,
        event: tip,
      };
    }
  }

  const event = preferredDocumentEvent(
    await nostrRuntime.querySync(relays, { kinds, authors: [pubkey], "#d": [docId] } as Filter),
  );
  if (!event) return null;
  const address = `${event.kind}:${event.pubkey}:${docId}`;

  let plaintext: string | null = null;
  try {
    plaintext = viewKey
      ? await decryptWithViewKey(viewKey, event.content)
      : await nip44SelfDecrypt(await signerManager.getSigner(), event.content);
  } catch {
    /* fall through to the metadata viewKey */
  }
  // No viewKey supplied and owner self-decrypt failed: the user may hold a granted
  // viewKey in their doc metadata (upstream's shared-doc discovery model).
  if (plaintext === null && !viewKey) {
    try {
      const meta = await fetchDocMetadata(address);
      if (meta?.viewKey) {
        plaintext = await decryptWithViewKey(meta.viewKey, event.content);
        viewKey = meta.viewKey;
      }
    } catch {
      /* return ciphertext if we can't decrypt */
    }
  }

  return {
    id: docId,
    address,
    kind: event.kind,
    ...(plaintext !== null
      ? await decodeBody(plaintext)
      : { title: `Document ${docId}`, content: event.content }),
    pubkey: event.pubkey,
    createdAt: event.created_at,
    isEncrypted: plaintext === null,
    viewKey,
    event,
  };
}

// ── v2 group resolution ─────────────────────────────────

/**
 * Fetch the newest roster for a document, decrypting with the viewKey.
 *
 * The owner's roster is stored in the same kind-34579 slot as the legacy
 * self-encrypted metadata, so read both encodings: v2 writes are viewKey-
 * encrypted, v1 writes self-encrypted. Whichever decrypts first wins.
 */
export async function fetchRoster(
  owner: string,
  d: string,
  viewKey: string,
  kind?: number,
): Promise<DocRoster | null> {
  const signer = await signerManager.getSigner();
  // The roster's `d` is the root address, which includes the document kind.
  const kinds = kind ? [kind] : [...DOCUMENT_KINDS];
  const events = await nostrRuntime.querySync(RELAYS(), {
    kinds: [PAGES_KINDS.docMetadata],
    authors: [owner],
    "#d": kinds.map((k) => rosterDTag(owner, d, k)),
  } as Filter);
  if (events.length === 0) return null;
  const newest = events.reduce((a, b) => (b.created_at > a.created_at ? b : a));

  const fromViewKey = await decodeRosterEvent(newest, viewKey);
  if (fromViewKey) return fromViewKey;
  try {
    return parseRosterPayload(await nip44SelfDecrypt(signer, newest.content));
  } catch {
    return null;
  }
}

/** True when `event.content` decrypts with the viewKey (authorized + not spam). */
async function decryptsWithViewKey(event: Event, viewKey: string): Promise<boolean> {
  try {
    await decryptWithViewKey(viewKey, event.content);
    return true;
  } catch {
    return false;
  }
}

/**
 * The document tip across authors: roster → author set (restricted) or the
 * capability room (open) → newest decryptable content event. Returns null when
 * there is no roster and no readable owner event.
 */
async function resolveContentTip(
  owner: string,
  d: string,
  viewKey: string,
  relays: string[],
  kinds: number[],
): Promise<Event | null> {
  const roster = await fetchRoster(owner, d, viewKey, kinds.length === 1 ? kinds[0] : undefined);
  const filter = isOpenRoster(roster)
    ? ({ kinds, "#a": [collabRoom(viewKey)] } as Filter)
    : ({
        kinds,
        authors: authorSet(owner, roster),
        "#d": [d],
      } as Filter);

  let candidates: Event[] = [];
  try {
    candidates = await nostrRuntime.querySync(relays, filter);
  } catch {
    return null;
  }
  const readable: Event[] = [];
  for (const event of candidates) {
    if (await decryptsWithViewKey(event, viewKey)) readable.push(event);
  }
  return selectTip(readable);
}

// ── Delete (NIP-09) ─────────────────────────────────────

export async function deletePage(address: string): Promise<void> {
  const signer = await signerManager.getSigner();
  const [kindStr, pubkey, dTag] = address.split(":");

  // e-tag every version of the addressable doc (upstream deleteEvent passes all
  // version ids) so relays can drop the individual events, not just the address.
  let versionIds: string[] = [];
  try {
    const versions = await nostrRuntime.querySync(RELAYS(), {
      kinds: [Number(kindStr)],
      authors: [pubkey],
      "#d": [dTag],
    } as Filter);
    versionIds = versions.map((v: Event) => v.id);
  } catch {
    /* address-only deletion still works */
  }

  const event: EventTemplate = {
    kind: 5,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ["a", address],
      ["k", kindStr],
      ...versionIds.map((id) => ["e", id]),
    ],
    content: "Deleted via Formstr",
  };
  const signed = await signer.signEvent(event);
  await nostrRuntime.publish(RELAYS(), signed);
}

/** NIP-09 deletion index: deleted `a`-addresses → newest deletion time, + deleted e-ids. */
export interface DeletionIndex {
  coordTimes: Map<string, number>;
  ids: Set<string>;
}

export async function fetchDeletions(relays: string[], authors: string[]): Promise<DeletionIndex> {
  const coordTimes = new Map<string, number>();
  const ids = new Set<string>();
  if (authors.length === 0) return { coordTimes, ids };

  const events = await nostrRuntime.querySync(relays, { kinds: [5], authors } as Filter);
  for (const ev of events) {
    for (const tag of ev.tags) {
      if (tag[0] === "a" && tag[1]) {
        const author = tag[1].split(":")[1];
        if (author && author !== ev.pubkey) continue; // same-author guard
        const prev = coordTimes.get(tag[1]) ?? 0;
        if (ev.created_at > prev) coordTimes.set(tag[1], ev.created_at);
      } else if (tag[0] === "e" && tag[1]) {
        ids.add(`${ev.pubkey}:${tag[1]}`);
      }
    }
  }
  return { coordTimes, ids };
}

export function isPageDeleted(event: Event, index: DeletionIndex): boolean {
  if (index.ids.has(`${event.pubkey}:${event.id}`)) return true;
  const dTag = event.tags.find((t) => t[0] === "d")?.[1] ?? "";
  const delTime = index.coordTimes.get(`${event.kind}:${event.pubkey}:${dTag}`);
  return delTime !== undefined && event.created_at <= delTime;
}

// ── Share ───────────────────────────────────────────────

/** Where Pages documents open (the standalone `nostr-docs` app). */
export const PAGES_APP_ORIGIN = "https://pages.formstr.app";

/** Pure builder: `<PAGES_APP_ORIGIN>/doc/<naddr>#<nkeys>` for an address + keys. */
export function generateShareLink(address: string, viewKey: string, editKey?: string): ShareResult {
  const [kindStr, pubkey, identifier] = address.split(":");
  const naddr = nip19.naddrEncode({ pubkey, kind: Number(kindStr), identifier });
  const nkeys = encodeNKeys({ viewKey, ...(editKey ? { editKey } : {}) });
  return { url: `${PAGES_APP_ORIGIN}/doc/${naddr}#${nkeys}`, address, viewKey, editKey };
}

/** A parsed Pages document link (`/doc/<naddr>#nkeys…` or legacy `/pages/…`). */
export interface ParsedPageLink {
  address: string;
  kind: number;
  owner: string;
  d: string;
  viewKey?: string;
  editKey?: string;
}

/**
 * Parse any Pages link: `https://pages.formstr.app/doc/<naddr>#<nkeys>`,
 * `https://formstr.app/pages/<naddr>#<nkeys>`, or a bare `naddr#nkeys`.
 * The view key lives only in the URL fragment, never on relays.
 */
export function parsePageLink(input: string): ParsedPageLink {
  const raw = input.trim();
  if (!raw) throw new Error("Not a valid Pages link: empty URL.");
  let url: URL;
  try {
    // A bare `naddr#nkeys` has no scheme; treat it as a Pages path for parsing.
    url = new URL(raw.startsWith("http://") || raw.startsWith("https://") ? raw : `${PAGES_APP_ORIGIN}/doc/${raw}`);
  } catch {
    throw new Error(`Not a valid Pages link: ${input}`);
  }
  const segments = url.pathname.split("/").filter(Boolean);
  const marker = segments.findIndex((s) => s === "doc" || s === "pages");
  const naddr = marker >= 0 ? segments[marker + 1] : segments[segments.length - 1];
  if (!naddr?.startsWith("naddr1")) {
    throw new Error(`Not a valid Pages link (missing naddr): ${input}`);
  }
  let decoded: ReturnType<typeof nip19.decode>;
  try {
    decoded = nip19.decode(naddr);
  } catch {
    throw new Error(`Not a valid Pages link (bad naddr): ${input}`);
  }
  if (decoded.type !== "naddr") {
    throw new Error(`Not a valid Pages link (not a document address): ${input}`);
  }
  const { kind, pubkey, identifier } = decoded.data;
  if (!pubkey || !identifier) {
    throw new Error(`Not a valid Pages link (incomplete naddr): ${input}`);
  }
  const fragment = url.hash.replace(/^#/, "");
  let viewKey: string | undefined;
  let editKey: string | undefined;
  if (fragment) {
    if (!fragment.startsWith("nkeys1")) {
      throw new Error(`Not a valid Pages link (bad key fragment): ${input}`);
    }
    try {
      const keys = decodeNKeys(fragment);
      if (keys.viewKey) viewKey = keys.viewKey;
      if (keys.editKey) editKey = keys.editKey;
    } catch {
      throw new Error(`Not a valid Pages link (unreadable key fragment): ${input}`);
    }
  }
  return {
    address: `${kind}:${pubkey}:${identifier}`,
    kind,
    owner: pubkey,
    d: identifier,
    ...(viewKey ? { viewKey } : {}),
    ...(editKey ? { editKey } : {}),
  };
}

/** Resolve a publish_page `address` argument: an address, naddr, or Pages link. */
function parseDocumentAddress(input: string): ParsedPageLink {
  const raw = input.trim();
  if (raw.startsWith("naddr1")) return parsePageLink(raw);
  if (raw.startsWith("http://") || raw.startsWith("https://")) return parsePageLink(raw);
  const ref = parseRootAddress(raw);
  if (!ref || !ref.owner || !ref.d) throw new Error(`Not a valid document address: ${input}`);
  return { address: rootAddress(ref.owner, ref.d, ref.kind), kind: ref.kind, owner: ref.owner, d: ref.d };
}

/** Minimum relays that must return the new version when read back. */
const MIN_CONFIRMED_RELAYS = 2;
const READ_BACK_TIMEOUT_MS = 5000;
const READ_BACK_ATTEMPTS = 3;
const READ_BACK_RETRY_DELAYS_MS = [1000, 2000];

export interface PublishPageParams {
  title: string;
  content: string;
  /** Existing page address / naddr / link; omit to create a new page. */
  address?: string;
}

export interface PublishedPage {
  url: string;
  address: string;
  /** Relays that returned the published version on read-back. */
  relays: string[];
}

function withTitle(title: string, content: string): string {
  const t = title.trim();
  if (!t) return content;
  const firstLine = content.trimStart().split("\n")[0]?.trim() ?? "";
  const heading = /^#{1,6}\s+(.*)$/.exec(firstLine)?.[1]?.trim();
  if (heading && heading.toLowerCase() === t.toLowerCase()) return content;
  return `# ${t}\n\n${content}`;
}

/** True when `relay` returns the exact signed event on an address read-back. */
function relayHasEvent(relay: string, event: Event, dTag: string): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let handle: { unsub(): void } | undefined;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try {
        handle?.unsub();
      } catch {
        /* best-effort */
      }
      resolve(ok);
    };
    timer = setTimeout(() => finish(false), READ_BACK_TIMEOUT_MS);
    try {
      handle = nostrRuntime.subscribe(
        [relay],
        [{ kinds: [event.kind], authors: [event.pubkey], "#d": [dTag] } as Filter],
        {
          onEvent: (ev) => {
            if (ev.id === event.id) finish(true);
          },
          onEose: () => finish(false),
        },
      );
    } catch {
      finish(false);
    }
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function confirmPublished(
  event: Event,
  dTag: string,
  relays: string[],
): Promise<string[]> {
  const confirmed = new Set<string>();
  for (let attempt = 0; attempt < READ_BACK_ATTEMPTS; attempt++) {
    const pending = relays.filter((relay) => !confirmed.has(relay));
    if (pending.length === 0) break;
    const checks = await Promise.all(pending.map((relay) => relayHasEvent(relay, event, dTag)));
    pending.forEach((relay, i) => {
      if (checks[i]) confirmed.add(relay);
    });
    // Two confirming relays are enough; don't wait on slow/missing ones.
    if (confirmed.size >= MIN_CONFIRMED_RELAYS) break;
    if (attempt < READ_BACK_ATTEMPTS - 1) {
      await sleep(READ_BACK_RETRY_DELAYS_MS[attempt] ?? 2000);
    }
  }
  return relays.filter((relay) => confirmed.has(relay));
}

async function decryptOwnMetadata(event: Event): Promise<DocMetadata | undefined> {
  try {
    const signer = await signerManager.getSigner();
    return parseMetadataJson(await nip44SelfDecrypt(signer, event.content));
  } catch {
    return undefined;
  }
}

async function decryptsWithOwner(event: Event): Promise<boolean> {
  try {
    const signer = await signerManager.getSigner();
    await nip44SelfDecrypt(signer, event.content);
    return true;
  } catch {
    return false;
  }
}

/**
 * Save the page's view-key record without clobbering a v2 editor roster that
 * shares the kind-34579 slot. A roster encrypted with the viewKey is
 * republished unchanged; an unreadable record is never overwritten.
 */
async function persistKeyRecord(
  address: string,
  d: string,
  kind: number,
  viewKey: string,
): Promise<Event> {
  const ref = parseRootAddress(address);
  if (!ref) throw new Error(`Not a valid document address: ${address}`);
  const prev = await fetchNewestDocMetadataEvent(address);
  if (prev) {
    const roster = await decodeRosterEvent(prev, viewKey);
    if (roster) return saveRoster(ref.owner, d, viewKey, roster, kind);
    const selfMeta = await decryptOwnMetadata(prev);
    if (!selfMeta) {
      throw new Error(
        `Cannot read the existing key record for ${address}; refusing to overwrite it. ` +
          "Pass the full Pages link including the #nkeys fragment so the existing key is kept.",
      );
    }
  }
  const { event } = await writeDocMetadata(address, { viewKey });
  return event;
}

/**
 * Publish a new encrypted page, or a new version of one this account already
 * published, under a view key minted on the first write. Reads the event back
 * from relays and fails unless at least two relays return it.
 */
export async function publishPage(params: PublishPageParams): Promise<PublishedPage> {
  const signer = await signerManager.getSigner();
  const author = await signer.getPublicKey();
  const relays = RELAYS();

  let dTag: string | undefined;
  let viewKey: string;

  if (params.address) {
    const ref = parseDocumentAddress(params.address);
    if (ref.owner !== author) {
      throw new Error("Only the account that published a page can update it.");
    }
    dTag = ref.d;
    const existing = await fetchNewestDocumentEvent(author, ref.d);
    if (!existing) throw new Error(`No page found at ${ref.address}.`);
    const newestMeta = await fetchNewestDocMetadataEvent(ref.address);
    const selfMeta = newestMeta ? await decryptOwnMetadata(newestMeta) : undefined;
    viewKey = ref.viewKey ?? (typeof selfMeta?.viewKey === "string" ? selfMeta.viewKey : undefined) ?? "";
    if (viewKey) {
      if (!(await decryptsWithViewKey(existing, viewKey))) {
        throw new Error(
          `The current version of ${ref.address} cannot be decrypted with ${
            ref.viewKey ? "the key in the link" : "the saved view key"
          }; refusing to re-encrypt it and break existing links.`,
        );
      }
    } else {
      if (!(await decryptsWithOwner(existing))) {
        throw new Error(
          `No readable view key is available for ${ref.address}. Pass the full Pages link ` +
            "(including the #nkeys fragment) so the existing key is kept; refusing to mint a " +
            "new key that would break existing links.",
        );
      }
      if (newestMeta && !selfMeta) {
        throw new Error(
          `Cannot read the existing key record for ${ref.address}; refusing to overwrite it.`,
        );
      }
      // Existing owner-self-encrypted page (e.g. from create_page): first publish_page
      // promotes it to a view-key page.
      viewKey = generateViewKey().hex;
    }
  } else {
    viewKey = generateViewKey().hex;
  }

  const page = await savePage({
    content: withTitle(params.title, params.content),
    ...(dTag ? { existingId: dTag } : {}),
    viewKey,
  });
  const event = page.event;
  if (!event) throw new Error("Page was not signed.");
  const link = generateShareLink(page.address, viewKey);

  const confirmed = await confirmPublished(event, page.id, relays);
  if (confirmed.length < MIN_CONFIRMED_RELAYS) {
    const missing = relays.filter((r) => !confirmed.includes(r));
    throw new Error(
      `Published page may already be on relays but was only confirmed by ${confirmed.length} ` +
        `of ${relays.length} relay(s); at least ${MIN_CONFIRMED_RELAYS} are required to report ` +
        `success. Address: ${page.address}. Link: ${link.url}. Check with read_page before ` +
        `publishing again to avoid duplicates.` +
        (missing.length ? ` Missing: ${missing.join(", ")}.` : ""),
    );
  }

  // Remember the view key so later updates at the same address keep the same
  // link. If the slot holds a v2 roster (editor list), preserve it.
  const recordEvent = await persistKeyRecord(page.address, page.id, page.kind, viewKey);
  const recordRelays = await confirmPublished(recordEvent, page.address, relays);
  if (recordRelays.length < MIN_CONFIRMED_RELAYS) {
    const missing = relays.filter((r) => !recordRelays.includes(r));
    throw new Error(
      `Page ${page.address} may already be published at ${link.url}, but its key record was ` +
        `only confirmed by ${recordRelays.length} of ${relays.length} relay(s) (at least ` +
        `${MIN_CONFIRMED_RELAYS} required). Address: ${page.address}. Check before publishing ` +
        `again to avoid duplicates.` +
        (missing.length ? ` Missing: ${missing.join(", ")}.` : ""),
    );
  }

  return { url: link.url, address: page.address, relays: confirmed };
}

/**
 * Read any Pages document from its link (the view key travels in the `#nkeys`
 * fragment), including links shared by someone else.
 */
export async function readPage(url: string): Promise<PageDocument> {
  const parsed = parsePageLink(url);
  const page = await fetchPage(parsed.owner, parsed.d, parsed.viewKey, parsed.kind);
  if (!page) throw new Error(`Page not found at ${parsed.address}.`);
  if (page.isEncrypted) {
    throw new Error(
      parsed.viewKey
        ? "Could not decrypt this page with the key in the link."
        : "This page link has no view key (nkeys fragment), so the encrypted document cannot be read.",
    );
  }
  return page;
}

export interface SharePageParams {
  address: string;
  content: string;
  canEdit: boolean;
  /** Reuse an existing viewKey/editKey (re-share) instead of minting fresh ones. */
  viewKey?: string;
  editKey?: string;
}

/**
 * Mint (or reuse) a viewKey (+ editKey iff `canEdit`), re-encrypt the doc under
 * the viewKey, re-sign (with the editKey when can-edit, else the owner), publish,
 * and return the `#nkeys` share link. Mirrors `handleGeneratePrivateLink` +
 * the upstream post-share bookkeeping (record keys in doc metadata; mark the
 * original with `sharedAs`).
 *
 * Edit re-share: when the doc already has a live shared copy (`sharedAs`) with
 * known keys, the existing link is returned WITHOUT republishing — republishing
 * would push our stale local copy over any edits collaborators made through the
 * live link (upstream ShareModal behavior).
 */
export async function sharePage(params: SharePageParams): Promise<ShareResult> {
  const signer = await signerManager.getSigner();
  const [, ownerPubkey, ...dParts] = params.address.split(":");
  const dTag = dParts.join(":");

  const originalMeta = await fetchDocMetadata(params.address).catch(() => undefined);
  if (params.canEdit && originalMeta?.sharedAs) {
    const sharedMeta = await fetchDocMetadata(originalMeta.sharedAs).catch(() => undefined);
    if (sharedMeta?.viewKey && sharedMeta.editKey) {
      return generateShareLink(originalMeta.sharedAs, sharedMeta.viewKey, sharedMeta.editKey);
    }
  }

  const viewKeyHex = params.viewKey ?? originalMeta?.viewKey ?? generateViewKey().hex;
  const editKeyHex = params.canEdit
    ? (params.editKey ?? originalMeta?.editKey ?? generateViewKey().hex)
    : undefined;

  const kind = Number(params.address.split(":")[0]);
  const previous =
    kind === PAGES_KINDS.richDocument ? await readOwnRichBody(params.address) : undefined;
  // A new address under the editKey starts its own chunk set; only Markdown-less
  // nodes and the DOCX source carry over.
  const body = await encodeBody(kind, params, previous && { doc: previous.doc, ooxml: previous.ooxml });
  const encrypted = await encryptWithViewKey(viewKeyHex, body.content);
  const authorPubkey = editKeyHex ? pubkeyFromHex(editKeyHex) : await signer.getPublicKey();
  const prevVersion = await fetchNewestDocumentEvent(authorPubkey, dTag);
  const template: EventTemplate = {
    kind,
    // Strictly supersede the version it replaces; created_at is in seconds, so
    // a share in the same second as the previous write would otherwise tie.
    created_at: Math.max(Math.floor(Date.now() / 1000), (prevVersion?.created_at ?? 0) + 1),
    tags: [["d", dTag]],
    content: encrypted,
  };
  const signed: Event = editKeyHex
    ? finalizeEvent(template, hexToBytes(editKeyHex))
    : await signer.signEvent(template);

  await nostrRuntime.publish(RELAYS(), signed);

  const newAddress = `${kind}:${signed.pubkey}:${dTag}`;

  // Record the share keys in doc metadata (upstream addSharedDoc) and, for an
  // edit-share of the user's own doc, mark the original as a backup pointing at
  // the shared copy (upstream setDocSharedAs).
  await saveDocMetadata(newAddress, {
    viewKey: viewKeyHex,
    ...(editKeyHex ? { editKey: editKeyHex } : {}),
  });
  if (editKeyHex && ownerPubkey === (await signer.getPublicKey())) {
    await saveDocMetadata(params.address, { sharedAs: newAddress });
  }

  return generateShareLink(newAddress, viewKeyHex, editKeyHex);
}

// ── v2 group sharing (multi-writer / realtime) ──────────

export interface GroupShareParams {
  address: string;
  /** The current content as Markdown, published under the viewKey (converted for rich docs). */
  content: string;
  mode?: DocMode;
  /** Initial editor/viewer roster (restricted mode). */
  members?: DocMember[];
  /** Reuse an existing viewKey instead of minting one (idempotent re-share). */
  viewKey?: string;
}

export interface GroupShareResult extends ShareResult {
  mode: DocMode;
  members: DocMember[];
}

/** Parts of a document address; tolerates colons in the identifier. */
function splitAddress(address: string): { kind: number; owner: string; d: string } | null {
  return parseRootAddress(address);
}

/**
 * The user's own current rich body at `address` (self- or viewKey-encrypted),
 * so republishing it keeps what Markdown cannot carry.
 */
async function readOwnRichBody(address: string): Promise<RichBody | undefined> {
  const ref = parseRootAddress(address);
  if (!ref) return undefined;
  const event = await fetchNewestDocumentEvent(ref.owner, ref.d);
  if (!event || event.kind !== ref.kind) return undefined;
  const own = await readRichBody(event.content);
  if (own) return own;
  const viewKey = (await fetchDocMetadata(address).catch(() => undefined))?.viewKey;
  return viewKey ? readRichBody(event.content, viewKey) : undefined;
}

/**
 * Publish the owner's own version of a group document, encrypted with the shared
 * viewKey and tagged `["a", room]` so open-mode readers find it without knowing
 * the owner's key. Signed by the owner's real signer (v2 keeps per-author slots;
 * only legacy edit-key shares sign with a shared key).
 */
export async function publishGroupContent(
  owner: string,
  d: string,
  viewKey: string,
  content: string,
  kind: number = PAGES_KINDS.document,
): Promise<Event> {
  const signer = await signerManager.getSigner();
  if ((await signer.getPublicKey()) !== owner) {
    throw new Error("Only the document owner can publish the root content");
  }
  const previous =
    kind === PAGES_KINDS.richDocument ? await readOwnRichBody(rootAddress(owner, d, kind)) : undefined;
  const prevVersion = await fetchNewestDocumentEvent(owner, d);
  const body = await encodeBody(kind, { content }, previous);
  const signed = await signer.signEvent({
    kind,
    created_at: Math.max(Math.floor(Date.now() / 1000), (prevVersion?.created_at ?? 0) + 1),
    tags: contentTags(d, viewKey),
    content: await encryptWithViewKey(viewKey, body.content),
  });
  await nostrRuntime.publish(RELAYS(), signed);
  return signed;
}

/**
 * Write the owner's viewKey-encrypted roster (kind 34579, d = root address).
 * Owner-only. Strictly supersedes the version it read from so a same-second
 * rewrite cannot be dropped by a relay's replaceable-slot check.
 */
export async function saveRoster(
  owner: string,
  d: string,
  viewKey: string,
  roster: DocRoster,
  kind: number = PAGES_KINDS.document,
): Promise<Event> {
  const signer = await signerManager.getSigner();
  if ((await signer.getPublicKey()) !== owner) {
    throw new Error("Only the document owner can write the roster");
  }
  const dTag = rosterDTag(owner, d, kind);
  const prevEvent = await fetchNewestDocMetadataEvent(dTag);
  const content = await encryptWithViewKey(viewKey, JSON.stringify(roster));
  const signed = await signer.signEvent({
    kind: PAGES_KINDS.docMetadata,
    created_at: Math.max(Math.floor(Date.now() / 1000), (prevEvent?.created_at ?? 0) + 1),
    tags: [["d", dTag]],
    content,
  });
  await nostrRuntime.publish(RELAYS(), signed);
  return signed;
}

/**
 * Turn the user's own document into a v2 group document: re-publish the owner's
 * content under a viewKey and write a roster. `restricted` (default) seeds the
 * editor list; `open` is the capability model (anyone with the link can write).
 * The address is unchanged — the share link is the root naddr + viewKey.
 */
export async function enableGroupSharing(params: GroupShareParams): Promise<GroupShareResult> {
  const ref = splitAddress(params.address);
  if (!ref) throw new Error(`Not a valid document address: ${params.address}`);
  const signer = await signerManager.getSigner();
  if ((await signer.getPublicKey()) !== ref.owner) {
    throw new Error("Only the document owner can share this document");
  }

  const existingMeta = await fetchDocMetadata(rootAddress(ref.owner, ref.d, ref.kind)).catch(
    () => undefined,
  );
  let viewKey = params.viewKey ?? existingMeta?.viewKey;
  if (!viewKey) {
    const existing = await fetchNewestDocumentEvent(ref.owner, ref.d);
    if (existing && !(await decryptsWithOwner(existing))) {
      throw new Error(
        `No view key is available for ${params.address}; pass viewKey or a full Pages link ` +
          "so sharing keeps the existing key and links.",
      );
    }
    viewKey = generateViewKey().hex;
  }
  const mode = params.mode ?? "restricted";
  const members = params.members ?? [];
  const address = rootAddress(ref.owner, ref.d, ref.kind);

  await publishGroupContent(ref.owner, ref.d, viewKey, params.content, ref.kind);
  await saveRoster(
    ref.owner,
    ref.d,
    viewKey,
    {
      v: 2,
      mode,
      ...(existingMeta?.title ? { title: existingMeta.title } : {}),
      tags: Array.isArray(existingMeta?.tags) ? existingMeta.tags : [],
      members,
    },
    ref.kind,
  );

  const link = generateShareLink(address, viewKey);
  return { ...link, mode, members };
}

/** Replace the roster's member list, preserving mode/title/tags. Owner-only. */
export async function updateRosterMembers(
  owner: string,
  d: string,
  viewKey: string,
  members: DocMember[],
  mode?: DocMode,
  kind: number = PAGES_KINDS.document,
): Promise<void> {
  const current = await fetchRoster(owner, d, viewKey, kind);
  await saveRoster(
    owner,
    d,
    viewKey,
    {
      v: 2,
      mode: mode ?? current?.mode ?? "restricted",
      title: current?.title,
      tags: current?.tags ?? [],
      members,
    },
    kind,
  );
}

/** Insert or update a member (idempotent by pubkey). */
export function upsertMember(members: DocMember[], pubkey: string, role: DocMember["role"]): DocMember[] {
  const next = members.filter((m) => m.pubkey !== pubkey);
  next.push({ pubkey, role });
  return next;
}

/** Remove a member by pubkey. */
export function removeMember(members: DocMember[], pubkey: string): DocMember[] {
  return members.filter((m) => m.pubkey !== pubkey);
}

// ── Shared-with-me docs (kind-34579 metadata entries with a viewKey) ──

/**
 * Shared docs, upstream model: every doc-metadata entry carrying a `viewKey` is a
 * shared/received doc (`[address, viewKey, editKey?]`). Legacy super-app kind-11234
 * list entries are merged in read-only and migrated into doc metadata best-effort,
 * so they become visible to pages.formstr.app too.
 */
export async function fetchSharedList(): Promise<SharedPageEntry[]> {
  const metadata = await fetchAllDocMetadata();
  const entries: SharedPageEntry[] = [];
  for (const [address, meta] of metadata) {
    if (typeof meta.viewKey !== "string" || !meta.viewKey) continue;
    entries.push(
      typeof meta.editKey === "string" && meta.editKey
        ? [address, meta.viewKey, meta.editKey]
        : [address, meta.viewKey],
    );
  }

  for (const entry of await fetchLegacySharedList()) {
    const [address, viewKey, editKey] = entry;
    if (metadata.get(address)?.viewKey) continue;
    entries.push(entry);
    try {
      await saveDocMetadata(address, { viewKey, ...(editKey ? { editKey } : {}) });
    } catch {
      /* migration is best-effort; the entry is still returned */
    }
  }
  return entries;
}

/** Read the legacy super-app kind-11234 list (migration source only). */
async function fetchLegacySharedList(): Promise<SharedPageEntry[]> {
  const signer = await signerManager.getSigner();
  const pubkey = await signer.getPublicKey();
  const events = await nostrRuntime.querySync(RELAYS(), {
    kinds: [PAGES_KINDS.sharedPagesList],
    authors: [pubkey],
  } as Filter);
  if (events.length === 0) return [];
  const newest = events.reduce((a, b) => (b.created_at > a.created_at ? b : a));
  try {
    const parsed = JSON.parse(await nip44SelfDecrypt(signer, newest.content)) as unknown;
    if (Array.isArray(parsed)) return parsed as SharedPageEntry[];
  } catch {
    /* corrupt / not ours */
  }
  return [];
}

/** Record one shared doc's keys in its kind-34579 metadata (upstream addSharedDoc). */
export async function addSharedPage(entry: SharedPageEntry): Promise<void> {
  const [address, viewKey, editKey] = entry;
  await saveDocMetadata(address, { viewKey, ...(editKey ? { editKey } : {}) });
}

/** Fetch + decrypt every doc shared with the user as summaries. */
export async function fetchSharedPages(): Promise<PageSummary[]> {
  const signer = await signerManager.getSigner();
  const userPubkey = await signer.getPublicKey();
  const entries = await fetchSharedList();
  const out: PageSummary[] = [];
  for (const [address, viewKey, editKey] of entries) {
    const ref = parseRootAddress(address);
    if (!ref) continue;
    const { owner, d: dTag } = ref;
    // The owner's own view-only shares keep the owner's address — they already
    // appear under "my pages" (upstream skips own-pubkey events the same way).
    if (owner === userPubkey) continue;
    const doc = await fetchPage(owner, dTag, viewKey, ref.kind);
    if (!doc) continue;
    // v2: write access is a roster role (or open mode), not an editKey.
    let canEdit = !!editKey;
    if (!canEdit) {
      const roster = await fetchRoster(owner, dTag, viewKey, ref.kind).catch(() => null);
      canEdit =
        isOpenRoster(roster) ||
        !!roster?.members.some((m) => m.pubkey === userPubkey && m.role === "editor");
    }
    out.push({
      id: dTag,
      address: rootAddress(owner, dTag, ref.kind),
      kind: ref.kind,
      title: doc.title,
      pubkey: owner,
      createdAt: doc.createdAt,
      isEncrypted: doc.isEncrypted,
      shared: true,
      canEdit,
      viewKey,
    });
  }
  return out;
}

// ── Doc metadata (kind 34579) ───────────────────────────

function parseMetadataJson(json: string): DocMetadata | undefined {
  const parsed = JSON.parse(json) as unknown;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as DocMetadata;
  }
  return undefined;
}

/** Newest decrypted metadata per doc address, for all of the user's docs. */
export async function fetchAllDocMetadata(): Promise<Map<string, DocMetadata>> {
  const signer = await signerManager.getSigner();
  const pubkey = await signer.getPublicKey();
  const events = await nostrRuntime.querySync(RELAYS(), {
    kinds: [PAGES_KINDS.docMetadata],
    authors: [pubkey],
  } as Filter);

  const newest = new Map<string, Event>();
  for (const ev of events) {
    const addr = ev.tags.find((t) => t[0] === "d")?.[1] ?? "";
    const prev = newest.get(addr);
    if (!prev || ev.created_at > prev.created_at) newest.set(addr, ev);
  }

  const result = new Map<string, DocMetadata>();
  for (const [addr, ev] of newest) {
    try {
      const meta = parseMetadataJson(await nip44SelfDecrypt(signer, ev.content));
      if (meta) result.set(addr, meta);
    } catch {
      /* skip corrupt */
    }
  }
  return result;
}

/** Newest kind-30169 metadata event for one doc address (newest across relays). */
async function fetchNewestDocMetadataEvent(address: string): Promise<Event | undefined> {
  const signer = await signerManager.getSigner();
  const pubkey = await signer.getPublicKey();
  const events = await nostrRuntime.querySync(RELAYS(), {
    kinds: [PAGES_KINDS.docMetadata],
    authors: [pubkey],
    "#d": [address],
  } as Filter);
  if (events.length === 0) return undefined;
  return events.reduce((a, b) => (b.created_at > a.created_at ? b : a));
}

/** Newest decrypted metadata for one doc address. */
export async function fetchDocMetadata(address: string): Promise<DocMetadata | undefined> {
  const signer = await signerManager.getSigner();
  const newest = await fetchNewestDocMetadataEvent(address);
  if (!newest) return undefined;
  try {
    return parseMetadataJson(await nip44SelfDecrypt(signer, newest.content));
  } catch {
    return undefined;
  }
}

/**
 * Read-merge-write one doc's metadata. NEVER write a bare patch: upstream stores
 * `viewKey`/`editKey`/`sharedAs`/`title` in the same object, so a blind overwrite
 * destroys the keys that grant access to a shared doc.
 */
async function writeDocMetadata(
  address: string,
  patch: Partial<DocMetadata>,
): Promise<{ metadata: DocMetadata; event: Event }> {
  const signer = await signerManager.getSigner();
  const prevEvent = await fetchNewestDocMetadataEvent(address);
  let existing: DocMetadata = {};
  if (prevEvent) {
    try {
      existing = parseMetadataJson(await nip44SelfDecrypt(signer, prevEvent.content)) ?? {};
    } catch {
      throw new Error(
        `Cannot read the existing key/metadata record for ${address}; refusing to overwrite it.`,
      );
    }
  }
  const merged: DocMetadata = { ...existing, ...patch };
  // Upstream nostr-docs types `tags` as a required field and reads `meta.tags.length`
  // unguarded (DocMetadataContext): a metadata object with no `tags` key makes
  // pages.formstr.app throw and drop ALL doc titles/tags/sharedAs. Always emit one.
  if (!Array.isArray(merged.tags)) merged.tags = [];

  const content = await nip44SelfEncrypt(signer, JSON.stringify(merged));
  const signed = await signer.signEvent({
    kind: PAGES_KINDS.docMetadata,
    // Strictly supersede the event this merge was read from: two saves in the
    // same second otherwise tie on created_at and NIP-01 tie-breaking (lowest
    // id wins) can resurrect the stale copy — losing a just-saved viewKey/title.
    created_at: Math.max(Math.floor(Date.now() / 1000), (prevEvent?.created_at ?? 0) + 1),
    tags: [["d", address]],
    content,
  });
  await nostrRuntime.publish(RELAYS(), signed);
  return { metadata: merged, event: signed };
}

export async function saveDocMetadata(
  address: string,
  patch: Partial<DocMetadata>,
): Promise<DocMetadata> {
  return (await writeDocMetadata(address, patch)).metadata;
}

// ── Doc tags / titles (metadata views) ──────────────────

export async function fetchDocTags(addresses: string[]): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (addresses.length === 0) return result;
  const signer = await signerManager.getSigner();
  const pubkey = await signer.getPublicKey();
  const events = await nostrRuntime.querySync(RELAYS(), {
    kinds: [PAGES_KINDS.docMetadata],
    authors: [pubkey],
    "#d": addresses,
  } as Filter);

  const newest = new Map<string, Event>();
  for (const ev of events) {
    const addr = ev.tags.find((t) => t[0] === "d")?.[1] ?? "";
    const prev = newest.get(addr);
    if (!prev || ev.created_at > prev.created_at) newest.set(addr, ev);
  }
  for (const [addr, ev] of newest) {
    try {
      const meta = parseMetadataJson(await nip44SelfDecrypt(signer, ev.content));
      if (meta && Array.isArray(meta.tags)) result.set(addr, meta.tags);
    } catch {
      /* skip corrupt */
    }
  }
  return result;
}

export async function setDocTags(address: string, tags: string[]): Promise<void> {
  await saveDocMetadata(address, { tags });
}

/** Set/clear a custom display title (rename) — blank clears it (upstream semantics). */
export async function setDocTitle(address: string, title: string): Promise<void> {
  await saveDocMetadata(address, { title: title || undefined });
}

/** Mark a doc as a backup of its shared (editKey-signed) copy. */
export async function setDocSharedAs(address: string, sharedAs: string): Promise<void> {
  await saveDocMetadata(address, { sharedAs });
}

// ── Helpers ─────────────────────────────────────────────

function extractTitle(markdown: string): string {
  const firstLine = markdown.trim().split("\n")[0] ?? "";
  return firstLine.replace(/^#+\s*/, "").trim() || "Untitled";
}

function randomId(length: number): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let result = "";
  for (const byte of crypto.getRandomValues(new Uint8Array(length))) {
    result += chars[byte % chars.length];
  }
  return result;
}
