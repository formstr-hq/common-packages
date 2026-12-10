// Wire constants, identical to the Formstr Sheets app (sheets.formstr.app, src/lib/constants.ts).

export const SHEET_KINDS = {
  /** The sheet itself: an encrypted v2 root, addressable by the sheet's own edit key. */
  sheet: 33460,
  /** Access granted to one person: the sheet's keys, NIP-44 encrypted to them. d = "<sheetId>:<pubkey>". */
  grant: 33461,
  /** One library entry per sheet, encrypted to its owner. d = the sheet's coordinate. */
  meta: 33462,
  /** BUD-03: the user's Blossom servers, as `server` tags. */
  blossomServers: 10063,
  /** NIP-78 app data (the servers the user unticked for uploads). */
  appData: 30078,
} as const;

/** The sheet event kind (collab/versions.ts names it this way). */
export const KIND_SHEET = SHEET_KINDS.sheet;

export const UPLOAD_PREFS_D = "formstr-sheets:upload-prefs";
export const CLIENT_TAG = "formstr-sheets";
export const APP_URL = "https://sheets.formstr.app";
export const SHARE_HASH_PREFIX = "#nkeys=";

/** The app's default relays. Keep an override a superset, or sheets stop showing up in the app. */
export const DEFAULT_RELAYS = [
  "wss://relay.formstr.app",
  "wss://relay.damus.io",
  "wss://relay.primal.net",
  "wss://nos.lol",
  "wss://relay.nostr.band",
];

/** Size of a new tab, as the app makes them. */
export const DEFAULT_ROWS = 200;
export const DEFAULT_COLS = 26;
