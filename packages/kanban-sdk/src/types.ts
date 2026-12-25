export interface Column {
  id: string;
  name: string;
  order: number;
}

export interface CardLink {
  boardPubkey: string;
  boardDTag: string;
  cardDTag: string;
  forwardLabel: string;
  reverseLabel: string;
}

export interface TrackedRef {
  eventId?: string;
  boardCoordinate?: string;
  cardDTag?: string;
}

export interface KanbanBoard {
  /** The `d` tag. Board identity is `kind:pubkey:id`. */
  id: string;
  pubkey: string;
  eventId: string;
  title: string;
  description: string;
  columns: Column[];
  /** Pubkeys the creator has promoted. They may re-column the board and manage its roster. */
  admins: string[];
  /** Everyone else with card-write access. Never overlaps `admins`. */
  participants: string[];
  /**
   * Private boards only: pubkeys left over from the removed Viewer role. Read so
   * a client can still show who holds a key, never written again.
   */
  legacyViewers: string[];
  /**
   * Patches created at or before this are inert. Set whenever the creator folds
   * admin patches into the board itself. Zero means never baked.
   */
  baked: number;
  noZap: boolean;
  createdAt: number;
  isPrivate: boolean;
  /** True for v0 boards: columns in JSON content, cards listed by board `a` tags. */
  legacy: boolean;
  /** Original tags, retained so edits can merge rather than rebuild. */
  rawTags: string[][];
  /** Private boards only: the board view key as an `nsec`, when known. */
  viewKey?: string;
  /** Team boards opened with `openTeam`: what reading and writing cards needs. */
  team?: {
    /** The board's first key, which its invitations carry. `viewKey` is the current one. */
    firstKey: string;
    /** Where the board's changes are kept. */
    relay: string;
    /** Every key we hold, oldest first. Older cards are still under older keys. */
    keys: string[];
    /** Computers that may work on cards for the person they belong to. */
    computers: { pubkey: string; person: string; name: string }[];
    /** Somebody who left holds the current key. An admin's app should call `renewTeamKey`. */
    needsKey: boolean;
    /** False once we've been removed, or before our newest key has arrived. */
    hasCurrentKey: boolean;
    lastChange: number;
  };
  /** Relay that accepted the board event, stored alongside the ref in a board list. */
  relayHint?: string;
}

export interface KanbanCard {
  /** The `d` tag. */
  id: string;
  /** Who signed this version — the rotator, after a rotation republished it. */
  pubkey: string;
  /**
   * Who actually wrote this card. Equals `pubkey` normally; after a key rotation
   * republished someone else's card, it is the original author recorded in the
   * payload (doc 05 §8) while `pubkey` is the rotator.
   */
  authorPubkey: string;
  /** True when this version is a rotator's copy of somebody else's card. */
  rotated: boolean;
  eventId: string;
  /** `30301:<pubkey>:<d>` of the owning board. */
  boardCoordinate: string;
  title: string;
  description: string;
  /** Column name on public boards; column id on private ones (Plan 2). */
  status?: string;
  rank: number;
  attachments: string[];
  assignees: string[];
  labels: string[];
  links: CardLink[];
  binned: boolean;
  isPrivate: boolean;
  createdAt: number;
  trackedKind?: number;
  trackedRef?: TrackedRef;
  rawTags: string[][];
  /**
   * Private cards only: when the card was first written. `createdAt` is the
   * newest version's and moves with every edit. Unset on cards older than this field.
   */
  firstCreatedAt?: number;
  /**
   * Private cards only: the key that signed the current value of each field, by
   * tag name (`place` is column and rank). Unlike `authorPubkey`, which any
   * editor could have written, these are checked signatures.
   */
  changedBy?: Record<string, string>;
}

export interface BoardDraft {
  title: string;
  description?: string;
  columns: Column[];
  admins?: string[];
  participants?: string[];
  /** Carried through an edit so it survives; nothing ever adds to it. */
  legacyViewers?: string[];
  /** Stamped by the creator when folding admin patches down. */
  baked?: number;
  noZap?: boolean;
  /** Write a 32301 under a fresh view key instead of a public 30301. */
  private?: boolean;
  /** Reuse this view key (`nsec`) instead of minting one. */
  viewKey?: string;
  /** Board list (`d` tag) to link a private board into. */
  listId?: string;
}

export interface CardDraft {
  /** The new card's id. Made up if not given; ignored on an update. */
  id?: string;
  title: string;
  description?: string;
  status?: string;
  rank?: number;
  attachments?: string[];
  assignees?: string[];
  labels?: string[];
  links?: CardLink[];
  /**
   * The host app's own tags. Written as they are and never interpreted; read
   * them back from `rawTags`. On a private card they're encrypted with the rest.
   * An update replaces the tags with the names given and keeps the others; a
   * name on its own (`["x"]`) removes them.
   */
  extraTags?: string[][];
}

export type BoardRole = "owner" | "admin" | "participant";

/** One board's entry in a board list: where it is, and the key that opens it. */
export interface BoardListRef {
  /** `32301:<author>:<d>` */
  coordinate: string;
  relayHint: string;
  /** The board view key as an `nsec`. Empty when unknown. */
  viewKey: string;
  /** Role as last known. Advisory — the board's own tags are authoritative. */
  role: BoardRole;
}

export interface KanbanBoardList {
  /** The `d` tag. */
  id: string;
  eventId: string;
  title: string;
  boards: BoardListRef[];
  createdAt: number;
}

/** A board key delivered by gift wrap, after verification. Doc 05 §6. */
export interface BoardInvitation {
  /** `32301:<author>:<d>` */
  coordinate: string;
  relayHint: string;
  /** The board view key as an `nsec` — this is what the invitation is FOR. */
  viewKey: string;
  /** Advisory. The decrypted board's own tags are authoritative. */
  role: BoardRole;
  inviterPubkey: string;
  message: string;
  /** Event id of the gift wrap, so a client can dedupe and dismiss. */
  wrapId: string;
  createdAt: number;
  /**
   * nsec of the key the wrap was signed with, when the inviter supplied one.
   * Dismissal uses it to sign a NIP-09 deletion *as the wrap's own author*,
   * which is the only way a recipient can delete a wrap they did not sign.
   */
  signingNsec?: string;
}

export interface KanbanComment {
  /** The `d` tag. */
  id: string;
  /** Who signed this version — the rotator, after a rotation republished it. */
  pubkey: string;
  /** Who actually wrote it: `rotated-author` when present, else `pubkey`. */
  authorPubkey: string;
  /** True when this version is a rotator's copy of somebody else's comment. */
  rotated: boolean;
  eventId: string;
  /** `32301:<author>:<d>` of the owning board. */
  boardCoordinate: string;
  /** The `d` identifier of the card being commented on. */
  cardId: string;
  content: string;
  mentions: string[];
  /** Parent comment's `d`, for one level of threading. */
  replyTo?: string;
  createdAt: number;
  rawTags: string[][];
}

export interface CommentDraft {
  /** The new comment's id. Made up if not given; ignored on an update. */
  id?: string;
  content: string;
  mentions?: string[];
  replyTo?: string;
  /** The host app's own tags; see `CardDraft.extraTags`. */
  extraTags?: string[][];
}
