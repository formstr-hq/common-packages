import type { Event, Filter } from "nostr-tools";

import type { NostrRuntime } from "../contracts";

/** Relays commonly stop at 500 events; none we use stops below this many. */
const MAYBE_MORE = 100;
const PAGE = 500;

/**
 * Everything matching a filter, however much there is.
 *
 * A relay answers with its newest few hundred events and says nothing about the
 * rest, so a single query silently shows part of a big board, and re-keying from
 * it would lose the remainder for good. Pages back by date until a relay has
 * nothing new.
 *
 * Each relay is paged by itself: they cut off at different points, and one
 * shared `until` would skip whatever the shorter answer had left out.
 *
 * More events than a page within one second can't be told apart by date, so
 * bulk writers must spread their timestamps (see `spreadCreatedAt`).
 */
export async function queryAll(
  runtime: NostrRuntime,
  relays: string[],
  filter: Filter,
): Promise<Event[]> {
  const all = new Map<string, Event>();
  await Promise.all(
    relays.map(async (relay) => {
      const seen = new Set<string>();
      let until = filter.until;
      for (;;) {
        const page = await runtime.querySync([relay], {
          ...filter,
          limit: PAGE,
          ...(until === undefined ? {} : { until }),
        });
        const before = seen.size;
        for (const event of page) {
          seen.add(event.id);
          all.set(event.id, event);
        }
        if (seen.size === before || page.length < MAYBE_MORE) return;
        until = Math.min(...page.map((event) => event.created_at));
      }
    }),
  );
  return [...all.values()];
}

/** Timestamps for a bulk write: at most 100 a second, so readers can page through them. */
export function spreadCreatedAt(index: number): number {
  return Math.floor(index / 100);
}
