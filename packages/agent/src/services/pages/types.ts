import type { Event } from "nostr-tools";

import type { PMNode, RichStorageState } from "./richDocument";

// ── Event Kinds ─────────────────────────────────────────
export const PAGES_KINDS = {
  /** Rich document: NIP-44 encrypted ProseMirror JSON envelope. New documents use this. */
  richDocument: 33458,
  /** Legacy Markdown document. Still read and written for existing pages; never for new ones. */
  document: 33457,
  /** Legacy super-app shared-with-me list — read-only migration source; upstream
   *  (nostr-docs) has no such kind. Shares now live in kind-34579 doc metadata. */
  sharedPagesList: 11234,
  docMetadata: 34579,
  comment: 1494,
  /** Ephemeral Yjs sync-protocol message (v2 realtime). Base64 Yjs update in a
   *  viewKey-encrypted `{a, m}` envelope; tag `["a", room]`. */
  crdtOp: 22457,
  /** Ephemeral Yjs awareness (presence) message (v2 realtime). Same envelope. */
  presence: 24578,
  /** Session→real-pubkey attestation token (v2 realtime). NEVER published: it is
   *  embedded inside the encrypted op/presence payload. */
  sessionAttestation: 34581,
} as const;

/** Every kind that stores an editable document body, preferred kind first. */
export const DOCUMENT_KINDS = [PAGES_KINDS.richDocument, PAGES_KINDS.document] as const;

export function isDocumentKind(kind: number): boolean {
  return kind === PAGES_KINDS.richDocument || kind === PAGES_KINDS.document;
}

/**
 * Address a personal legacy page lives at once upgraded to the rich kind: same
 * author and d-tag. Null for anything that is not a legacy document address.
 */
export function upgradedDocumentAddress(address: string): string | null {
  const [kind, pubkey, ...rest] = address.split(":");
  const d = rest.join(":");
  if (Number(kind) !== PAGES_KINDS.document || !pubkey || !d) return null;
  return `${PAGES_KINDS.richDocument}:${pubkey}:${d}`;
}

// ── Data Structures ─────────────────────────────────────

export interface PageDocument {
  id: string; // d-tag
  address: string; // "kind:pubkey:dtag"
  /** 33458 (rich) or 33457 (legacy Markdown). */
  kind: number;
  title: string;
  /** Markdown — the stored body for legacy docs, a projection of `doc` for rich ones. */
  content: string;
  /** The canonical ProseMirror body of a rich document. */
  doc?: PMNode;
  /** Where a rich body is stored (chunk manifest, Blossom key, DOCX source). */
  storage?: RichStorageState;
  pubkey: string;
  createdAt: number;
  isEncrypted: boolean;
  viewKey?: string;
  editKey?: string;
  event?: Event;
}

export interface PageSummary {
  id: string;
  address: string;
  kind: number;
  title: string;
  pubkey: string;
  createdAt: number;
  isEncrypted: boolean;
  tags?: string[];
  /** True for docs received via a share link (doc-metadata entries with a viewKey). */
  shared?: boolean;
  /** True when the share carried an editKey (recipient can edit). */
  canEdit?: boolean;
  /** The doc's viewKey (hex), when known (shared docs / owner's own shares). */
  viewKey?: string;
  /** Address of the shared (editKey-signed) copy — the original is a read-only backup. */
  sharedAs?: string;
}

/** One entry in the kind-11234 shared-with-me list: [address, viewKey, editKey?]. */
export type SharedPageEntry = [string, string] | [string, string, string];

export interface ShareResult {
  url: string;
  address: string;
  viewKey: string;
  editKey?: string;
}

/**
 * Per-document private metadata (kind 34579, d = doc address, NIP-44 self-encrypted
 * JSON) — exact upstream nostr-docs `DocMetadata`. Entries with a `viewKey` double
 * as the shared-with-me index (upstream `SharedDocsContext` discovery model).
 * Unknown keys are preserved on rewrite.
 */
export interface DocMetadata {
  tags?: string[];
  /** Custom display title (rename); blank/absent = derive from first Markdown line. */
  title?: string;
  viewKey?: string;
  editKey?: string;
  /** Address of the shared (editKey-signed) copy of this doc. */
  sharedAs?: string;
  [key: string]: unknown;
}

// ── Comments (kind 1494) ────────────────────────────────

export type PageCommentType = "comment" | "suggestion";

export interface PageCommentDraft {
  content: string;
  type: PageCommentType;
  /** The quoted document text the comment is anchored to. */
  quote?: string;
  /** Surrounding text used to re-anchor the quote after edits. */
  context?: { prefix: string; suffix: string };
}

export interface PageComment extends PageCommentDraft {
  id: string;
  author: string;
  createdAt: number;
}

export interface LocalStoredPage {
  address: string;
  content: string;
  viewKey?: string;
  editKey?: string;
  pendingBroadcast: boolean;
  savedAt: number;
  trashedAt?: number;
}
