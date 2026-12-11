import { finalizeEvent, generateSecretKey, getPublicKey, nip44, type Event, type EventTemplate, type Filter } from "nostr-tools";

import type { NostrRuntime, SheetsSigner, SubscriptionHandle } from "../src/contracts";

/** In-memory relay with NIP-01 replacement for replaceable (10000-19999) and addressable (30000-39999) kinds. */
export class FakeRuntime implements NostrRuntime {
  readonly published: Event[] = [];
  private readonly store = new Map<string, Event>();

  private keyOf(event: Event): string {
    if (event.kind >= 30000 && event.kind < 40000) return `${event.kind}:${event.pubkey}:${event.tags.find((t) => t[0] === "d")?.[1] ?? ""}`;
    if (event.kind >= 10000 && event.kind < 20000) return `${event.kind}:${event.pubkey}`;
    return event.id;
  }

  async publish(_relays: string[], event: Event): Promise<void> {
    this.published.push(event);
    const key = this.keyOf(event);
    const existing = this.store.get(key);
    if (!existing || event.created_at > existing.created_at || (event.created_at === existing.created_at && event.id < existing.id)) this.store.set(key, event);
  }

  async querySync(_relays: string[], filter: Filter): Promise<Event[]> {
    return [...this.store.values()].filter((event) => {
      if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
      if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
      if (filter.ids && !filter.ids.includes(event.id)) return false;
      for (const [key, values] of Object.entries(filter)) {
        if (!key.startsWith("#")) continue;
        const tagValues = event.tags.filter((t) => t[0] === key.slice(1)).map((t) => t[1]);
        if (!(values as string[]).some((v) => tagValues.includes(v))) return false;
      }
      return true;
    });
  }

  subscribe(): SubscriptionHandle {
    return { unsub: () => {} };
  }
}

export function fakeSigner(secretKey = generateSecretKey()): SheetsSigner & { pubkey: string } {
  const pubkey = getPublicKey(secretKey);
  const key = (peer: string) => nip44.v2.utils.getConversationKey(secretKey, peer);
  return {
    pubkey,
    getPublicKey: async () => pubkey,
    signEvent: async (template: EventTemplate) => finalizeEvent(template, secretKey) as Event,
    nip44Encrypt: async (peer, plaintext) => nip44.v2.encrypt(plaintext, key(peer)),
    nip44Decrypt: async (peer, ciphertext) => nip44.v2.decrypt(ciphertext, key(peer)),
  };
}

/** A Blossom server in memory: BUD-02 upload/get, BUD-06 HEAD. Records which keys signed uploads. */
export function fakeBlossom(origin = "https://blossom.test") {
  const blobs = new Map<string, Uint8Array>();
  const uploads: { authorization: string | null }[] = [];
  const fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    if (url.origin !== origin) return new Response("unknown server", { status: 502 });
    const method = (init.method ?? "GET").toUpperCase();
    if (method === "HEAD") return new Response(null, { status: 200 });
    if (method === "PUT" && url.pathname === "/upload") {
      const bytes = new Uint8Array(init.body as ArrayBuffer);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const sha = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
      blobs.set(sha, bytes);
      uploads.push({ authorization: new Headers(init.headers).get("authorization") });
      return Response.json({ sha256: sha, size: bytes.length, url: `${origin}/${sha}`, uploaded: Math.floor(Date.now() / 1000) });
    }
    const blob = blobs.get(url.pathname.slice(1).split(".")[0]);
    return blob ? new Response(blob as BodyInit, { status: 200 }) : new Response("not found", { status: 404 });
  };
  return { origin, blobs, uploads, fetch: fetch as typeof globalThis.fetch };
}
