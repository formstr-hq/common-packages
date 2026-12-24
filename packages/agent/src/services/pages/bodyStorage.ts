import { BlossomClient } from "@formstr/core";
import { finalizeEvent, generateSecretKey } from "nostr-tools";

import {
  parseDocumentContent,
  serializeRichDocument,
  serializeRichDocumentManifest,
  titleAndPreview,
  type BodyChunkRef,
  type BodyManifest,
  type EncryptedBlobRef,
  type OoxmlSource,
  type ParsedDocumentContent,
  type PMNode,
} from "./richDocument";
import { bytesToHex, hexToBytes } from "./viewKey";

/**
 * Storage for kind-33458 bodies — exact port of `nostr-docs/src/lib/bodyChunking.ts`.
 *
 * Small bodies stay inline in the (NIP-44 encrypted) event. Once the envelope
 * would exceed `INLINE_ENVELOPE_LIMIT` the body moves to AES-GCM encrypted,
 * content-defined chunks on Blossom and the event keeps only a manifest plus a
 * title/preview. Promotion is one-way: a chunked page stays chunked when it
 * shrinks, so readers and caches never see it oscillate around the threshold.
 */

/** Keep inline while the serialized envelope is comfortably below relay caps. */
export const INLINE_ENVELOPE_LIMIT = 72_000;

/**
 * Default Blossom servers for chunked page bodies. Multiple servers are tried
 * in parallel: blossom.primal.net rejects generic binary ciphertext with HTTP
 * 415, so a server that accepts octet-stream uploads (nostr.download) is
 * included first.
 */
export const DEFAULT_PAGES_BLOSSOM_SERVERS = [
  "https://nostr.download",
  "https://blossom.primal.net",
  "https://blossom.oxtr.dev",
];

const CHUNK_MIN = 16 * 1024;
const CHUNK_MAX = 256 * 1024;
const CHUNK_MASK = 0xffff; // ~64 KiB average with a content-defined boundary

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Content-defined chunking. A rolling hash keeps unchanged chunks stable across
 * edits, so a save only uploads the chunks that changed. Must stay identical to
 * the app's so both clients reuse each other's chunks.
 */
export function chunkBytes(bytes: Uint8Array): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let start = 0;
  let hash = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    hash = ((hash << 1) + hash + bytes[index]) >>> 0;
    const size = index - start + 1;
    const boundary = size >= CHUNK_MIN && (hash & CHUNK_MASK) === 0;
    if (boundary || size >= CHUNK_MAX || index === bytes.length - 1) {
      chunks.push(bytes.slice(start, index + 1));
      start = index + 1;
      hash = 0;
    }
  }
  return chunks;
}

function bodyBytes(doc: PMNode): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ format: "prosemirror-json-body", version: 1, doc }));
}

// ── Encrypted blobs (same format as Pages attachments) ──

async function encryptBytes(
  bytes: Uint8Array,
): Promise<{ encrypted: Uint8Array; decryptionKey: string; decryptionNonce: string }> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, bytes as unknown as ArrayBuffer),
  );
  const rawKey = new Uint8Array(await crypto.subtle.exportKey("raw", key));
  return { encrypted, decryptionKey: bytesToHex(rawKey), decryptionNonce: bytesToHex(nonce) };
}

/** Fetch and decrypt a Blossom blob into its original bytes. */
export async function fetchEncryptedBytes(ref: EncryptedBlobRef): Promise<Uint8Array> {
  if (!ref.src || !ref.decryptionKey || !ref.decryptionNonce) {
    throw new Error("Encrypted blob reference is incomplete");
  }
  const response = await fetch(ref.src);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const key = await crypto.subtle.importKey(
    "raw",
    hexToBytes(ref.decryptionKey) as unknown as ArrayBuffer,
    "AES-GCM",
    false,
    ["decrypt"],
  );
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: hexToBytes(ref.decryptionNonce) as unknown as ArrayBuffer },
    key,
    await response.arrayBuffer(),
  );
  return new Uint8Array(decrypted);
}

/**
 * Encrypt and upload to every server in parallel; the first success wins. The
 * BUD-02 auth event is signed by the document-scoped `authSecret`, so autosave
 * never prompts the user's signer (and uploads don't link to their pubkey).
 */
async function uploadEncryptedBytes(
  servers: string[],
  bytes: Uint8Array,
  mimeType: string,
  filename: string,
  authSecret: Uint8Array,
): Promise<EncryptedBlobRef> {
  if (servers.length === 0) throw new Error("No Blossom server configured");
  const { encrypted, decryptionKey, decryptionNonce } = await encryptBytes(bytes);
  const x = await sha256Hex(encrypted);
  const now = Math.floor(Date.now() / 1000);
  const auth = finalizeEvent(
    {
      kind: 24242,
      created_at: now,
      tags: [
        ["t", "upload"],
        ["x", x],
        ["expiration", String(now + 60 * 60)],
      ],
      content: "Upload file",
    },
    authSecret,
  );

  const errors: string[] = [];
  const attempts = servers.map(async (server) => {
    try {
      return await new BlossomClient(server.replace(/\/$/, "")).upload(
        encrypted,
        auth,
        "application/octet-stream",
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push(`${server}: ${message}`);
      throw err;
    }
  });
  let uploaded;
  try {
    // Return as soon as one server accepts; don't wait for a slow/failing one.
    uploaded = await Promise.any(attempts);
  } catch {
    throw new Error(`All blossom uploads failed:\n${errors.join("\n")}`);
  }
  return {
    src: uploaded.url,
    decryptionKey,
    decryptionNonce,
    x,
    mimeType,
    size: bytes.byteLength,
    filename,
  };
}

// ── Prepare / resolve ───────────────────────────────────

export interface PreparedRichDocument {
  /** Plaintext envelope to encrypt into the event. */
  content: string;
  bodyManifest?: BodyManifest;
  blossomKey?: string;
}

export interface RichStorageOptions {
  ooxml?: OoxmlSource;
  /** Blossom servers for chunk uploads; defaults to the app's default. */
  servers?: string[];
  /** Manifest of the version being replaced — keeps the page chunked, reuses chunks. */
  previous?: BodyManifest;
  /** The page's existing Blossom auth key (hex); minted on first promotion. */
  blossomKey?: string;
}

/** Store a rich doc inline when small, or as encrypted Blossom chunks when large. */
export async function prepareRichDocumentForStorage(
  doc: PMNode,
  options: RichStorageOptions = {},
): Promise<PreparedRichDocument> {
  const inline = serializeRichDocument(doc, options.ooxml);
  const servers = options.servers ?? DEFAULT_PAGES_BLOSSOM_SERVERS;
  if (servers.length === 0) return { content: inline };
  if (!options.previous && new TextEncoder().encode(inline).byteLength <= INLINE_ENVELOPE_LIMIT) {
    return { content: inline };
  }

  const blossomKey = options.blossomKey ?? bytesToHex(generateSecretKey());
  const authSecret = hexToBytes(blossomKey);
  const reusable = new Map<string, BodyChunkRef>();
  for (const chunk of options.previous?.chunks ?? []) {
    if (chunk.plainHash && chunk.plainSize != null) reusable.set(`${chunk.plainHash}:${chunk.plainSize}`, chunk);
  }

  const chunks = chunkBytes(bodyBytes(doc));
  const refs: BodyChunkRef[] = [];
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    const plainHash = await sha256Hex(chunk);
    const plainSize = chunk.byteLength;
    const kept = reusable.get(`${plainHash}:${plainSize}`);
    if (kept) {
      refs.push({ ...kept, plainHash, plainSize });
      continue;
    }
    const ref = await uploadEncryptedBytes(servers, chunk, "application/json", `page-body-${index}.json`, authSecret);
    refs.push({ ...ref, plainHash, plainSize });
  }

  const { title, preview } = titleAndPreview(doc);
  const bodyManifest: BodyManifest = {
    version: 1,
    chunks: refs,
    plaintextBytes: chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
  };
  return {
    content: serializeRichDocumentManifest({ title, preview, bodyManifest, ooxml: options.ooxml, blossomKey }),
    bodyManifest,
    blossomKey,
  };
}

/** Resolve a chunked body into the canonical rich document (no-op when inline). */
export async function resolveRichDocument(raw: string): Promise<ParsedDocumentContent> {
  const parsed = parseDocumentContent(raw);
  if (parsed.kind !== "rich" || !parsed.bodyManifest) return parsed;

  const parts = await Promise.all(parsed.bodyManifest.chunks.map((chunk) => fetchEncryptedBytes(chunk)));
  const body = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    body.set(part, offset);
    offset += part.byteLength;
  }
  const decoded = JSON.parse(new TextDecoder().decode(body)) as { doc?: PMNode };
  if (!decoded.doc) throw new Error("Stored page body is missing its document");
  return { ...parsed, doc: decoded.doc };
}

