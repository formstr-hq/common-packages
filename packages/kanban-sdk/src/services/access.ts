import type { KanbanBoard } from "../types";

/** The creator, every admin, and every participant may write cards. */
export function canEditCards(board: KanbanBoard, pubkey: string): boolean {
  if (!pubkey) return false;
  if (board.pubkey === pubkey) return true;
  if (board.admins.includes(pubkey) || board.participants.includes(pubkey)) return true;
  return !!board.team?.computers.some((c) => c.pubkey === pubkey);
}

/** Every key whose cards count: the people, and their computers. */
export function cardWriters(board: KanbanBoard): Set<string> {
  return new Set([
    board.pubkey,
    ...board.admins,
    ...board.participants,
    ...(board.team?.computers ?? []).map((c) => c.pubkey),
  ]);
}

/** The person behind a key: themselves, or whoever the computer belongs to. */
export function personOf(board: KanbanBoard, pubkey: string): string {
  return board.team?.computers.find((c) => c.pubkey === pubkey)?.person ?? pubkey;
}

/**
 * Who may re-column the board, rename it, and change its roster.
 *
 * The creator plus whoever they have promoted. An admin does this by publishing
 * a patch, never by re-signing the board event, which stays addressable to the
 * creator's key alone.
 *
 * Kept in its own module because both the card services and the patch service
 * need it, and importing one from the other would close a cycle.
 */
export function canAdminister(board: KanbanBoard, pubkey: string): boolean {
  if (!pubkey) return false;
  return board.pubkey === pubkey || board.admins.includes(pubkey);
}
