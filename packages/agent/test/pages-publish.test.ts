import { webcrypto } from "node:crypto";

import {
  LocalSigner,
  relayManager,
  resetNostrRuntime,
  setNostrRuntime,
  signerManager,
  type NostrRuntimeContract,
  type SubscribeOptions,
} from "@formstr/core";
import type { Event, Filter } from "nostr-tools";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

if (!(globalThis as { crypto?: Crypto }).crypto?.getRandomValues) {
  (globalThis as { crypto?: Crypto }).crypto = webcrypto as unknown as Crypto;
}

// SignerManager persists the active account to localStorage.
if (typeof (globalThis as { localStorage?: Storage }).localStorage === "undefined") {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    },
  });
}

import { publishPage, readPage } from "../src/services/pages/service";

const ALL_RELAYS = ["wss://one.test", "wss://two.test", "wss://three.test"];

function matchesFilter(event: Event, filter: Filter): boolean {
  if (filter.ids && !filter.ids.includes(event.id)) return false;
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
  for (const [key, value] of Object.entries(filter)) {
    if (!key.startsWith("#") || !Array.isArray(value)) continue;
    const tagName = key.slice(1);
    if (!event.tags.some((t) => t[0] === tagName && (value as string[]).includes(t[1] ?? ""))) return false;
  }
  return true;
}

/** In-memory per-relay event store with addressable replacement semantics. */
class MemoryNetwork implements NostrRuntimeContract {
  readonly accept = new Set<string>(ALL_RELAYS);
  private readonly relays = new Map<string, Event[]>();

  store(relay: string, event: Event): void {
    const list = this.relays.get(relay) ?? [];
    if (event.kind >= 30000 && event.kind < 40000) {
      const d = event.tags.find((t) => t[0] === "d")?.[1] ?? "";
      const idx = list.findIndex(
        (e) =>
          e.kind === event.kind &&
          e.pubkey === event.pubkey &&
          (e.tags.find((t) => t[0] === "d")?.[1] ?? "") === d,
      );
      if (idx >= 0) {
        const prev = list[idx];
        const newer =
          event.created_at > prev.created_at ||
          (event.created_at === prev.created_at && event.id < prev.id);
        if (!newer) return;
        list.splice(idx, 1);
      }
    }
    list.push(event);
    this.relays.set(relay, list);
  }

  private matching(relays: string[], filters: Filter[]): Event[] {
    const byId = new Map<string, Event>();
    for (const relay of relays) {
      for (const event of this.relays.get(relay) ?? []) {
        if (filters.some((f) => matchesFilter(event, f))) byId.set(event.id, event);
      }
    }
    return [...byId.values()];
  }

  async publish(relays: string[], event: Event): Promise<void> {
    for (const relay of relays) {
      if (this.accept.has(relay)) this.store(relay, event);
    }
  }

  async querySync(relays: string[], filter: Filter): Promise<Event[]> {
    return this.matching(relays, [filter]);
  }

  async fetchOne(relays: string[], filter: Filter): Promise<Event | null> {
    return (await this.querySync(relays, filter))[0] ?? null;
  }

  subscribe(_relays: string[], filters: Filter[], options?: SubscribeOptions) {
    const events = this.matching(_relays, filters);
    let closed = false;
    queueMicrotask(() => {
      if (closed) return;
      for (const event of events) options?.onEvent?.(event);
      if (!closed) options?.onEose?.();
    });
    return {
      unsub: () => {
        closed = true;
      },
    };
  }

  dispose(): void {
    this.relays.clear();
  }
}

let network: MemoryNetwork;

async function useSigner(signer: LocalSigner): Promise<string> {
  const pubkey = await signer.getPublicKey();
  signerManager.setActiveSigner(signer, "local", pubkey);
  return pubkey;
}

beforeEach(() => {
  network = new MemoryNetwork();
  setNostrRuntime(network);
  vi.spyOn(relayManager, "getRelaysForModule").mockReturnValue([...ALL_RELAYS]);
});

afterEach(() => {
  vi.restoreAllMocks();
  resetNostrRuntime();
});

describe("publish_page service", () => {
  it("publishes with a view key, updates the same address/key, and keeps the second version within a second", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const owner = await useSigner(new LocalSigner());

    const first = await publishPage({ title: "Notes", content: "first body" });
    expect(first.address).toMatch(new RegExp(`^33458:${owner}:`));
    expect(first.url).toMatch(/^https:\/\/pages\.formstr\.app\/doc\/naddr1/);
    expect(first.url).toContain("#nkeys1");
    expect([...first.relays].sort()).toEqual([...ALL_RELAYS].sort());

    const firstRead = await readPage(first.url);
    expect(firstRead.title).toBe("Notes");
    expect(firstRead.content).toContain("first body");

    const second = await publishPage({
      title: "Notes",
      content: "second body",
      address: first.address,
    });
    expect(second.address).toBe(first.address);
    expect(second.url).toBe(first.url); // same address + same view key

    const secondRead = await readPage(first.url);
    expect(secondRead.content).toContain("second body");
    expect(secondRead.createdAt).toBe(firstRead.createdAt + 1);

    const stored = await network.querySync(ALL_RELAYS, {
      kinds: [33458],
      authors: [owner],
    });
    expect(stored.some((e) => e.content.includes("second body"))).toBe(false);
  });

  it("errors when every relay refuses the publish", async () => {
    await useSigner(new LocalSigner());
    network.accept.clear();
    await expect(publishPage({ title: "Notes", content: "body" })).rejects.toThrow(
      /confirmed by 0 of 3|at least 2/i,
    );
  });

  it("errors when only one relay has the published version", async () => {
    await useSigner(new LocalSigner());
    network.accept.delete(ALL_RELAYS[1]);
    network.accept.delete(ALL_RELAYS[2]);
    await expect(publishPage({ title: "Notes", content: "body" })).rejects.toThrow(
      /confirmed by 1 of 3|at least 2/i,
    );
  });

  it("read_page opens the link under a different account (new and legacy link formats)", async () => {
    await useSigner(new LocalSigner());
    const published = await publishPage({ title: "Shared research", content: "readable by anyone" });

    await useSigner(new LocalSigner()); // a different account
    const page = await readPage(published.url);
    expect(page.title).toBe("Shared research");
    expect(page.content).toContain("readable by anyone");

    const legacyUrl = published.url.replace(
      "https://pages.formstr.app/doc/",
      "https://formstr.app/pages/",
    );
    const legacy = await readPage(legacyUrl);
    expect(legacy.content).toContain("readable by anyone");
  });

  it("rejects updating another account's page", async () => {
    await useSigner(new LocalSigner());
    const published = await publishPage({ title: "Mine", content: "body" });
    await useSigner(new LocalSigner());
    await expect(
      publishPage({ title: "Not mine", content: "x", address: published.address }),
    ).rejects.toThrow(/Only the account/i);
  });
});
