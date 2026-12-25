import type { BoardRole, Column, KanbanBoard } from "../types";

/**
 * A team board: the creator's board event, which never changes, plus a list of
 * signed changes to who is on it, which key it uses, and what it's called.
 *
 * Every change is its own event, so its date is the event's own and a relay can
 * check it. They are read from one relay, named in the board, so everybody sees
 * them in one order. `docs/adr/0004-team-boards.md`.
 *
 * A change is encrypted under the board's FIRST key, which everyone who was ever
 * on it has. That is enough to work out who is on the board and to pick up newer
 * keys. The title and columns are sealed again under the current key, so someone
 * who was removed can't follow them.
 */

/** Marks a board as a team board, in the creator's payload. */
export const TEAM_TAG = "team";

export interface TeamComputer {
  pubkey: string;
  /** Whose computer it is. It counts only while they are on the board. */
  person: string;
  name: string;
}

/** A change, decrypted. */
export interface TeamEvent {
  id: string;
  pubkey: string;
  created_at: number;
  rows: string[][];
}

export interface TeamKey {
  /** Public half; names the key without giving it away. */
  id: string;
  /** Everyone it was given to: people and computers. */
  holders: Set<string>;
}

export interface TeamRoster {
  owner: string;
  admins: Set<string>;
  people: Set<string>;
  computers: Map<string, TeamComputer>;
  /** Oldest first; the first is the board's own. */
  keys: TeamKey[];
  /** The newest key nobody who has left was given, else the newest. */
  current: string;
  /** Somebody who has left holds every key: an admin has to make another. */
  needsKey: boolean;
  /** The changes that counted, in order. */
  counted: TeamEvent[];
}

const byDate = (a: TeamEvent, b: TeamEvent): number =>
  a.created_at - b.created_at || (a.id < b.id ? -1 : 1);

/**
 * Who is on the board now. Everyone runs this over the same events and gets the
 * same answer.
 *
 * - A change counts if its signer was the creator or an admin at that point.
 * - Admins may remove anyone but the creator, other admins included.
 * - Only the creator can make someone an admin.
 * - Anyone may leave, and may add or withdraw their own computers. A computer's
 *   key changes nothing here, whoever it belongs to.
 */
export function foldTeam(
  board: Pick<KanbanBoard, "pubkey" | "admins" | "participants">,
  firstKey: string,
  events: TeamEvent[],
): TeamRoster {
  const owner = board.pubkey;
  const admins = new Set(board.admins);
  const people = new Set([owner, ...board.admins, ...board.participants]);
  const computers = new Map<string, TeamComputer>();
  const keys: TeamKey[] = [{ id: firstKey, holders: new Set(people) }];
  const counted: TeamEvent[] = [];

  for (const event of [...events].sort(byDate)) {
    const by = event.pubkey;
    if (!people.has(by)) continue;
    const admin = by === owner || admins.has(by);
    let counts = false;

    for (const [name, target, extra] of event.rows) {
      if (!target) continue;
      if (name === "remove" && target !== owner && (admin || target === by)) {
        people.delete(target);
        admins.delete(target);
        counts = true;
      } else if (name === "add" && admin && target !== owner) {
        // Whoever claimed this key as their computer was wrong about it.
        computers.delete(target);
        people.add(target);
        // Everyone who joins is sent the board's first key, and with it every
        // older card. Newer keys arrive as `key` rows.
        keys[0].holders.add(target);
        if (by === owner) {
          if (extra === "admin") admins.add(target);
          else admins.delete(target);
        }
        counts = true;
      } else if (name === "computer" && !people.has(target)) {
        const known = computers.get(target);
        // The first person to claim a computer keeps it.
        if (known && known.person !== by) continue;
        computers.set(target, { pubkey: target, person: by, name: extra ?? "" });
        keys[0].holders.add(target);
        counts = true;
      } else if (name === "computer-removed" && computers.get(target)?.person === by) {
        computers.delete(target);
        counts = true;
      }
    }

    // After the roster, so a removal and its new key are one step.
    for (const [name, id, holder] of event.rows) {
      if (name !== "key" || !id || !holder) continue;
      const known = keys.find((key) => key.id === id);
      const person = computers.get(by)?.person ?? by;
      // People may pass a key on to their own computers; only admins make one.
      if (known && (admin || computers.get(holder)?.person === person)) {
        known.holders.add(holder);
      } else if (!known && admin) {
        keys.push({ id, holders: new Set([by, holder]) });
      } else continue;
      counts = true;
    }
    if (!counts && event.rows.some((row) => row[0] === "sealed") && admin) counts = true;
    if (counts) counted.push(event);
  }

  for (const [pubkey, computer] of computers) {
    if (!people.has(computer.person) || people.has(pubkey)) computers.delete(pubkey);
  }

  const inside = (holder: string) => people.has(holder) || computers.has(holder);
  const safe = keys.filter((key) => [...key.holders].every(inside));
  return {
    owner,
    admins,
    people,
    computers,
    keys,
    current: (safe.at(-1) ?? keys[keys.length - 1]).id,
    needsKey: safe.length === 0,
    counted,
  };
}

/** The title, description and columns after the sealed changes, in order. */
export function foldDetails(
  board: Pick<KanbanBoard, "title" | "description" | "columns">,
  changes: string[][][],
): { title: string; description: string; columns: Column[] } {
  let { title, description } = board;
  const columns = new Map(board.columns.map((column) => [column.id, column]));
  for (const rows of changes) {
    for (const [name, value, extra, order] of rows) {
      if (name === "title") title = value ?? title;
      else if (name === "description") description = value ?? "";
      else if (name === "col" && value) {
        columns.set(value, {
          id: value,
          name: extra ?? "",
          order: Number.parseInt(order ?? "0", 10) || 0,
        });
      } else if (name === "col-removed" && value) columns.delete(value);
    }
  }
  return {
    title,
    description,
    columns: [...columns.values()].sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1)),
  };
}

export const teamRole = (roster: TeamRoster, pubkey: string): BoardRole | null =>
  pubkey === roster.owner
    ? "owner"
    : roster.admins.has(pubkey)
      ? "admin"
      : roster.people.has(pubkey)
        ? "participant"
        : null;
