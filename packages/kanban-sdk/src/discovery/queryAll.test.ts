import type { Event, Filter } from "nostr-tools";
import { describe, expect, it } from "vitest";

import type { NostrRuntime } from "../contracts";
import { queryAll } from "./queryAll";

/** Relays that answer with their newest `cap` events, like real ones. */
function capped(relays: Record<string, { cap: number; events: Event[] }>): NostrRuntime {
  return {
    querySync: async (urls: string[], filter: Filter) =>
      urls.flatMap((url) =>
        relays[url].events
          .filter((e) => filter.until === undefined || e.created_at <= filter.until)
          .sort((a, b) => b.created_at - a.created_at)
          .slice(0, Math.min(relays[url].cap, filter.limit ?? Infinity)),
      ),
    subscribe: () => ({ unsub: () => {} }),
    publish: async () => {},
  };
}
const events = (n: number, prefix: string): Event[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`,
    pubkey: "p",
    kind: 32302,
    created_at: 1000 + Math.floor(i / 10),
    tags: [],
    content: "",
    sig: "",
  }));

describe("queryAll", () => {
  it("reads past a relay's limit", async () => {
    const runtime = capped({ a: { cap: 500, events: events(1700, "a") } });
    expect(await queryAll(runtime, ["a"], { kinds: [32302] })).toHaveLength(1700);
  });

  it("pages each relay by itself when their limits differ", async () => {
    const runtime = capped({
      a: { cap: 500, events: events(1200, "a") },
      b: { cap: 200, events: events(900, "b") },
    });
    expect(await queryAll(runtime, ["a", "b"], { kinds: [32302] })).toHaveLength(2100);
  });
});
