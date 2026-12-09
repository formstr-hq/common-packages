// Library and sharing records, byte-compatible with the Formstr Sheets app (src/lib/types.ts there).

export type SheetRole = "owner" | "editor" | "viewer";

export interface Collaborator {
  pubkey: string;
  npub: string;
  name?: string;
  picture?: string;
  role: "viewer" | "editor";
  grantedAt?: number;
}

/**
 * One sheet in someone's library: where it lives and the keys to it. The owner keeps one per sheet
 * in a kind 33462 event encrypted to themselves; people it is shared with get theirs from a grant.
 * Times are milliseconds.
 */
export interface LibraryEntry {
  id: string;
  /** `33460:<editPubkey>:<id>`, the sheet event's address. */
  coordinate: string;
  /** Public key of the sheet's own edit key, which signs every version of it. */
  editPubkey: string;
  /** Decrypts the sheet (hex secret key). */
  viewKey: string;
  /** Signs new versions (hex secret key). Absent for viewers. */
  editKey?: string;
  title: string;
  role: SheetRole;
  ownerPubkey: string;
  ownerName?: string;
  ownerPicture?: string;
  createdAt: number;
  updatedAt: number;
  lastOpenedAt?: number;
  sharedWith: Collaborator[];
  template?: string;
  color?: string;
  relayHints?: string[];
  lastEventAt?: number;
  lastEventId?: string;
  source?: "owned" | "grant" | "link";
  /** Bytes the sheet takes in storage (encrypted root plus its Blossom blobs), as last seen. */
  storedBytes?: number;
}

export interface SheetMetaPayload {
  version: 1;
  entry: LibraryEntry;
  deleted?: boolean;
}

export interface SheetIndexPayload {
  version: 1;
  entries: LibraryEntry[];
}

export interface SheetGrantPayload {
  version: 1;
  sheetId: string;
  coordinate: string;
  editPubkey: string;
  viewKey: string;
  editKey?: string;
  title: string;
  role: "viewer" | "editor";
  ownerPubkey: string;
  ownerName?: string;
  grantedAt: number;
  revoked?: boolean;
  color?: string;
  relayHints?: string[];
}
