import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  INLINE_ENVELOPE_LIMIT,
  chunkBytes,
  prepareRichDocumentForStorage,
  resolveRichDocument,
} from "./bodyStorage";
import { parseDocumentContent, type PMNode } from "./richDocument";

/** In-memory Blossom server behind a stubbed `fetch`. */
function fakeBlossom() {
  const blobs = new Map<string, Uint8Array>();
  const uploads: Array<{ url: string; auth: { pubkey: string; tags: string[][] } }> = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const body = new Uint8Array(init.body as ArrayBuffer);
      const sha = (init.headers as Record<string, string>)["X-SHA-256"];
      blobs.set(sha, body);
      const auth = JSON.parse(atob((init.headers as Record<string, string>).Authorization.slice(6)));
      uploads.push({ url, auth });
      return new Response(JSON.stringify({ sha256: sha, url: `https://blossom.test/${sha}`, size: body.byteLength }));
    }
    const blob = blobs.get(url.split("/").pop()!);
    return blob ? new Response(blob as unknown as BodyInit) : new Response("missing", { status: 404 });
  });
  return { blobs, uploads, fetchMock };
}

/**
 * A doc whose serialized body is roughly `paragraphs * 1 KiB` of pseudo-random
 * words (repetitive text never hits a content-defined boundary).
 */
function bigDoc(paragraphs: number): PMNode {
  const words = ["lorem", "ipsum", "dolor", "sit", "amet", "nostr", "pages", "rich", "chunk", "relay"];
  let state = 42;
  const next = () => (state = (state * 1103515245 + 12345) >>> 0) % words.length;
  return {
    type: "doc",
    content: Array.from({ length: paragraphs }, (_, i) => ({
      type: "paragraph",
      content: [{ type: "text", text: `p${i} ${Array.from({ length: 180 }, () => words[next()]).join(" ")}` }],
    })),
  };
}

let blossom: ReturnType<typeof fakeBlossom>;
beforeEach(() => {
  blossom = fakeBlossom();
  vi.stubGlobal("fetch", blossom.fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("chunkBytes", () => {
  it("splits deterministically within the size bounds and loses nothing", () => {
    const bytes = new TextEncoder().encode(JSON.stringify(bigDoc(400)));
    const chunks = chunkBytes(bytes);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.slice(0, -1).every((c) => c.byteLength >= 16 * 1024 && c.byteLength <= 256 * 1024)).toBe(true);
    expect(chunks.reduce((n, c) => n + c.byteLength, 0)).toBe(bytes.byteLength);
    expect(chunkBytes(bytes).map((c) => c.byteLength)).toEqual(chunks.map((c) => c.byteLength));
  });
});

describe("prepareRichDocumentForStorage", () => {
  it("keeps a small body inline and uploads nothing", async () => {
    const doc: PMNode = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "hi" }] }] };
    const prepared = await prepareRichDocumentForStorage(doc);
    expect(JSON.parse(prepared.content)).toEqual({ format: "prosemirror-json", version: 1, doc });
    expect(prepared.bodyManifest).toBeUndefined();
    expect(blossom.fetchMock).not.toHaveBeenCalled();
  });

  it("moves a large body to encrypted chunks and resolves it back", async () => {
    const doc = bigDoc(400);
    expect(JSON.stringify(doc).length).toBeGreaterThan(INLINE_ENVELOPE_LIMIT);

    const prepared = await prepareRichDocumentForStorage(doc, { servers: ["https://blossom.test"] });
    const envelope = JSON.parse(prepared.content);
    expect(envelope.doc).toBeUndefined();
    expect(envelope.title).toMatch(/^p0 /);
    expect(envelope.bodyManifest.chunks.length).toBeGreaterThan(1);
    expect(prepared.content.length).toBeLessThan(INLINE_ENVELOPE_LIMIT);

    // Ciphertext only on the server, and uploads are signed by the doc-scoped key.
    const plain = new TextDecoder().decode([...blossom.blobs.values()][0]);
    expect(plain).not.toContain("nostr");
    expect(new Set(blossom.uploads.map((u) => u.auth.pubkey)).size).toBe(1);

    const resolved = await resolveRichDocument(prepared.content);
    expect(resolved.kind === "rich" && resolved.doc).toEqual(doc);
  });

  it("falls back to another default Blossom server when one returns 415", async () => {
    const blobs = new Map<string, Uint8Array>();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://blossom.primal.net")) {
        return new Response("upload rejected: unsupported media type", { status: 415 });
      }
      if (url.startsWith("https://blossom.oxtr.dev")) {
        return new Response("unauthorized", { status: 401 });
      }
      if (init?.method === "PUT") {
        const body = new Uint8Array(init.body as ArrayBuffer);
        const sha = (init.headers as Record<string, string>)["X-SHA-256"];
        blobs.set(sha, body);
        return new Response(JSON.stringify({ sha256: sha, url: `https://nostr.download/${sha}` }));
      }
      const blob = blobs.get(url.split("/").pop()!);
      return blob ? new Response(blob as unknown as BodyInit) : new Response("missing", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const prepared = await prepareRichDocumentForStorage(bigDoc(400));
    expect(prepared.bodyManifest?.chunks.length).toBeGreaterThan(1);
    expect(fetchMock.mock.calls.some((c) => String(c[0]).startsWith("https://nostr.download/upload"))).toBe(true);
    const resolved = await resolveRichDocument(prepared.content);
    expect(resolved.kind === "rich" && resolved.doc).toEqual(bigDoc(400));
  });

  it("re-uploads only changed chunks on the next save", async () => {
    const first = await prepareRichDocumentForStorage(bigDoc(400), { servers: ["https://blossom.test"] });
    const uploadedFirst = blossom.uploads.length;

    const edited = bigDoc(400);
    edited.content![399].content![0].text += " (edited)";
    const second = await prepareRichDocumentForStorage(edited, {
      servers: ["https://blossom.test"],
      previous: first.bodyManifest,
      blossomKey: first.blossomKey,
    });

    expect(blossom.uploads.length - uploadedFirst).toBeLessThan(uploadedFirst);
    expect(second.blossomKey).toBe(first.blossomKey);
    const resolved = await resolveRichDocument(second.content);
    expect(resolved.kind === "rich" && resolved.doc).toEqual(edited);
  });

  it("keeps a promoted page chunked after it shrinks (one-way promotion)", async () => {
    const first = await prepareRichDocumentForStorage(bigDoc(400), { servers: ["https://blossom.test"] });
    const small: PMNode = { type: "doc", content: [{ type: "paragraph" }] };
    const second = await prepareRichDocumentForStorage(small, {
      servers: ["https://blossom.test"],
      previous: first.bodyManifest,
      blossomKey: first.blossomKey,
    });
    expect(parseDocumentContent(second.content)).toMatchObject({ kind: "rich", bodyManifest: expect.any(Object) });
  });

  it("throws instead of returning a partial doc when a chunk is missing", async () => {
    const prepared = await prepareRichDocumentForStorage(bigDoc(400), { servers: ["https://blossom.test"] });
    blossom.blobs.clear();
    await expect(resolveRichDocument(prepared.content)).rejects.toThrow("HTTP 404");
  });
});
