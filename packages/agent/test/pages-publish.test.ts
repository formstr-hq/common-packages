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

import {
  enableGroupSharing,
  fetchRoster,
  parsePageLink,
  publishPage,
  readPage,
} from "../src/services/pages/service";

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
  /** Kinds dropped on publish (simulates every relay refusing that record). */
  readonly refuseKinds = new Set<number>();
  /** Hide metadata/key records from querySync (but keep them for subscribe read-back). */
  hideMetadataFromQuery = false;
  /** Hold back each relay's first subscription for these kinds (tests read-back retry). */
  readonly holdBackKindOnce = new Set<number>();
  private readonly heldBack = new Set<string>();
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
    if (this.refuseKinds.has(event.kind)) return;
    for (const relay of relays) {
      if (this.accept.has(relay)) this.store(relay, event);
    }
  }

  async querySync(relays: string[], filter: Filter): Promise<Event[]> {
    if (
      this.hideMetadataFromQuery &&
      filter.kinds?.some((k) => k >= 30000 && k < 40000 && k !== 33458 && k !== 33457)
    ) {
      return [];
    }
    return this.matching(relays, [filter]);
  }

  async fetchOne(relays: string[], filter: Filter): Promise<Event | null> {
    return (await this.querySync(relays, filter))[0] ?? null;
  }

  subscribe(relayList: string[], filters: Filter[], options?: SubscribeOptions) {
    let events = this.matching(relayList, filters);
    const keyPrefix = relayList.join(",");
    for (const kind of this.holdBackKindOnce) {
      const key = `${keyPrefix}:${kind}`;
      if (events.some((e) => e.kind === kind) && !this.heldBack.has(key)) {
        this.heldBack.add(key);
        events = events.filter((e) => e.kind !== kind);
      }
    }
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

  it("does not duplicate a title that already starts the Markdown", async () => {
    await useSigner(new LocalSigner());
    const published = await publishPage({ title: "Notes", content: "# Notes\n\nbody" });
    const page = await readPage(published.url);
    expect(page.content.match(/# Notes/g)?.length).toBe(1);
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

  it("preserves the link key and editor roster across share_page_collab and publish_page", async () => {
    const owner = await useSigner(new LocalSigner());
    const first = await publishPage({ title: "Notes", content: "first body" });
    const other = new LocalSigner();
    const editor = await other.getPublicKey();
    const viewKey = parsePageLink(first.url).viewKey!;

    // share_page_collab without an explicit viewKey must reuse the saved key.
    await enableGroupSharing({
      address: first.address,
      content: "collab body",
      mode: "restricted",
      members: [{ pubkey: editor, role: "editor" }],
    });
    const d = first.address.split(":").slice(2).join(":");
    const rosterBefore = await fetchRoster(owner, d, viewKey, 33458);
    expect(rosterBefore?.members).toEqual([{ pubkey: editor, role: "editor" }]);

    // Updating with the full link keeps the key and does not overwrite the roster.
    const updated = await publishPage({
      title: "Notes",
      content: "updated body",
      address: first.url,
    });
    expect(updated.url).toBe(first.url);
    expect(updated.address).toBe(first.address);
    const page = await readPage(first.url);
    expect(page.content).toContain("updated body");
    const rosterAfter = await fetchRoster(owner, d, viewKey, 33458);
    expect(rosterAfter?.members).toEqual([{ pubkey: editor, role: "editor" }]);

    // Without the link (and with the roster hiding the key record), update refuses
    // instead of minting a new key.
    await expect(
      publishPage({ title: "Notes", content: "bad update", address: first.address }),
    ).rejects.toThrow(/view key|key record|refusing/i);
    expect((await readPage(first.url)).content).toContain("updated body");
  });

  it("errors when relays refuse the key record on first publish", async () => {
    await useSigner(new LocalSigner());
    network.refuseKinds.add(34579);
    await expect(publishPage({ title: "Notes", content: "body" })).rejects.toThrow(
      /key record.*Address: 33458:/i,
    );
  });

  it("uses the link's key when relays do not return the key record", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    await useSigner(new LocalSigner());
    const first = await publishPage({ title: "Notes", content: "first body" });
    network.hideMetadataFromQuery = true;
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_100_000);

    const second = await publishPage({
      title: "Notes",
      content: "second body",
      address: first.url,
    });
    expect(second.address).toBe(first.address);
    expect(second.url).toBe(first.url);
    expect((await readPage(first.url)).content).toContain("second body");
  });

  it("retries relay read-back before failing", async () => {
    await useSigner(new LocalSigner());
    network.holdBackKindOnce.add(33458);
    const result = await publishPage({ title: "Notes", content: "body" });
    expect(result.relays.length).toBeGreaterThanOrEqual(2);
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
