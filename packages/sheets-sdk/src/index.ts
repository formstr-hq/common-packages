export { SheetsSDK, readRange, summarizeTabs } from "./SheetsSDK";
export type { RangeRead, SheetRef, SheetsSDKOptions, TabSummary } from "./SheetsSDK";

export {
  ReadOnlySheetError,
  SheetNotFoundError,
  SignerRequiredError,
  UnsupportedSheetFormatError,
} from "./contracts";
export type { NostrRuntime, SheetsCtx, SheetsSigner, SubscriptionHandle } from "./contracts";
export { SimplePoolRuntime } from "./runtime/pool";

export { APP_URL, CLIENT_TAG, DEFAULT_RELAYS, SHARE_HASH_PREFIX, SHEET_KINDS } from "./constants";
export type { Collaborator, LibraryEntry, SheetGrantPayload, SheetMetaPayload, SheetRole } from "./types";

export {
  cellFromInput,
  cellName,
  columnIndex,
  columnName,
  displayOf,
  findTab,
  newWorkbook,
  parseCell,
  parseRange,
  recalculate,
  usedExtent,
  valueOf,
  writeCell,
} from "./cells";
export type { CellAddress, CellInput, CellRange } from "./cells";

export type {
  CellKind,
  CellPrimitive,
  WorkbookCell,
  WorkbookCellStyle,
  WorkbookDocument,
  WorkbookSheet,
} from "./format/workbook";

// Lower level: the services the facade is built from, for hosts that manage their own entries.
export { coordinateFor, entryFromShareLink, listEntries, parseCoordinate, saveEntry, shareLink, uploadServers } from "./services";
export { createSheet, deleteSheet, openSheet, saveSheet } from "./services";
export type { OpenOptions, OpenedSheet } from "./services";

// Storage format, for tools that read sheet events directly.
export { decodeSheetEvent, decryptWithSecret, encryptWithSecret, generateDocKeys, sheetEventFromRoot } from "./format/sheetEvent";
export { isSheetRootV2, NoStorageServerError, SheetTooLargeToOpenError, type SheetRootV2 } from "./format/root";
