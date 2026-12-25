/**
 * Field-by-field merging of a private card's versions.
 *
 * A card edited by several people exists once per signer: each publishes at
 * their own `32302:<pubkey>:<d>`, so nobody's version replaces anybody else's.
 * Showing only the newest throws the others' changes away: one person moves a
 * card, another renames it, and the move is gone. So every version carries when
 * each field last changed, and readers take the newest of each field.
 *
 *   ["changed", <field>, <created_at of the event that changed it>, <pubkey>]
 *
 * Every write carries the whole merged card with all its stamps, so any single
 * version is a complete card on its own.
 */

export interface CardVersion {
  id: string;
  pubkey: string;
  created_at: number;
  /** The decrypted payload. */
  inner: string[][];
}

export interface MergedCard {
  inner: string[][];
  /** The newest version: its id and signer stand for the card. */
  newest: CardVersion;
  /** Who last changed each field. */
  changedBy: Record<string, string>;
}

interface Stamp {
  at: number;
  by: string;
}

const STAMP = "changed";

/** Which field a tag belongs to. Column and rank are one: a move sets both. */
const FIELD_OF: Record<string, string> = { s: "place", rank: "place" };
const fieldOf = (tagName: string): string => FIELD_OF[tagName] ?? tagName;

/** The card's identity and the stamps themselves; never merged as fields. */
const FIXED = new Set(["d", "a", STAMP]);

/** Same rule as NIP-01: newest, ties by lowest id. */
const newerVersion = (a: CardVersion, b: CardVersion): boolean =>
  a.created_at !== b.created_at ? a.created_at > b.created_at : a.id < b.id;

const newerStamp = (a: Stamp, b: Stamp): boolean => (a.at !== b.at ? a.at > b.at : a.by < b.by);

function fieldTags(inner: string[][]): Map<string, string[][]> {
  const fields = new Map<string, string[][]>();
  for (const tag of inner) {
    if (!tag[0] || FIXED.has(tag[0])) continue;
    const field = fieldOf(tag[0]);
    fields.set(field, [...(fields.get(field) ?? []), tag]);
  }
  return fields;
}

/**
 * When and by whom a version says a field changed.
 *
 * A writer that stamps always leaves a stamp at the event's own time. A version
 * without one comes from a client that doesn't (or is the card's first): its
 * old stamps were merely copied along, so the whole version counts as changed
 * when it was written, which is how those clients see it too.
 */
function stampReader(version: CardVersion): (field: string) => Stamp {
  const stamps = new Map<string, Stamp>();
  let stamping = false;
  for (const tag of version.inner) {
    if (tag[0] !== STAMP) continue;
    const at = Number.parseInt(tag[2] ?? "", 10);
    if (!Number.isFinite(at)) continue;
    if (at === version.created_at) stamping = true;
    // Nothing can have changed after the event saying so was written.
    stamps.set(tag[1] ?? "", {
      at: Math.min(at, version.created_at),
      by: tag[3] ?? version.pubkey,
    });
  }
  if (!stamping) return () => ({ at: version.created_at, by: version.pubkey });
  return (field) => stamps.get(field) ?? { at: 0, by: version.pubkey };
}

/** One card out of all its versions. The order they're given in makes no difference. */
export function mergeCardVersions(versions: CardVersion[]): MergedCard | null {
  if (versions.length === 0) return null;
  const sorted = [...versions].sort((a, b) => (newerVersion(a, b) ? -1 : 1));
  const newest = sorted[0];
  const read = sorted.map((version) => ({
    version,
    fields: fieldTags(version.inner),
    stampOf: stampReader(version),
  }));

  const names = new Set<string>();
  for (const { version, fields } of read) {
    for (const name of fields.keys()) names.add(name);
    // A stamp with no tags is a field somebody cleared.
    for (const tag of version.inner) if (tag[0] === STAMP && tag[1]) names.add(tag[1]);
  }

  const inner = newest.inner.filter((tag) => tag[0] === "d" || tag[0] === "a");
  const stamps: string[][] = [];
  const changedBy: Record<string, string> = {};

  for (const name of names) {
    let best = { from: read[0], stamp: read[0].stampOf(name) };
    for (const from of read.slice(1)) {
      const stamp = from.stampOf(name);
      if (newerStamp(stamp, best.stamp)) {
        best = { from, stamp };
      } else if (stamp.at === best.stamp.at && stamp.by === best.stamp.by) {
        // Two copies of one change: believe the person who made it over someone
        // who passed it on.
        if (from.version.pubkey === stamp.by && best.from.version.pubkey !== stamp.by) {
          best = { from, stamp };
        }
      }
    }
    inner.push(...(best.from.fields.get(name) ?? []));
    stamps.push([STAMP, name, String(best.stamp.at), best.stamp.by]);
    // `by` in a stamp is only the word of whoever signed that version. If no
    // version of their own backs it, name the signer instead.
    changedBy[name] = best.from.version.pubkey;
  }

  return { inner: [...inner, ...stamps], newest, changedBy };
}

/** `next` as a payload to sign: stamps what differs from `merged`, keeps the rest. */
export function stampChanges(
  merged: string[][],
  next: string[][],
  at: number,
  by: string,
): string[][] {
  const before = fieldTags(merged);
  const after = fieldTags(next);
  const stamps = new Map<string, string[]>();
  for (const tag of merged) if (tag[0] === STAMP && tag[1]) stamps.set(tag[1], tag);

  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const same = JSON.stringify(before.get(name) ?? []) === JSON.stringify(after.get(name) ?? []);
    if (!same) stamps.set(name, [STAMP, name, String(at), by]);
  }

  return [
    ...next.filter((tag) => tag[0] !== STAMP),
    ...stamps.values(),
    // Marks this version as stamped even when no field changed (see stampReader).
    [STAMP, "", String(at), by],
  ];
}
