// Building and reading the sheet event (kind 33460). Ported from the app's src/lib/crypto.ts, without its
// upload-card progress reporting.
//
// The event's content is the v2 root, NIP-44 encrypted with the sheet's view key (to itself). The root
// points at Blossom chunks holding the cells. The event is signed by the sheet's own edit key, so anyone
// holding that key (an editor, a share link) can publish a new version.

import { finalizeEvent, generateSecretKey, getPublicKey, nip44, type Event, type EventTemplate } from "nostr-tools";
import { bytesToHex, hexToBytes } from "nostr-tools/utils";
import type { FileSigner } from "@formstr/drive-sdk";

import { CLIENT_TAG, SHEET_KINDS } from "../constants";
import { UnsupportedSheetFormatError } from "../contracts";
import {
  MAX_REPLICAS,
  PayloadTooLargeError,
  chunkLimitFor,
  downloadTabBody,
  editKeySigner,
  learnServerLimit,
  prepareTab,
  sanitizeServers,
  uploadFrames,
  type BlossomEnv,
  type UploadedBlob,
} from "./blossom";
import { chunkEntry, MIN_CHUNK_BYTES, planTab, type ChunkMemory, type PlannedChunk } from "./chunks";
import { ArrayAxis, RunAxis, formulaToIds } from "./idRefs";
import { padCols, padRuns } from "./ids";
import {
  FRAME_TYPE_TAB_INDEX,
  NoStorageServerError,
  ROOT_MAX_BYTES,
  ROOT_VERSION,
  ROOT_VERSION_COLLAB,
  assertOpenable,
  buildBlossomRoot,
  isSheetRootV2,
  parseRootV2,
  rootSize,
  serializeRoot,
  storageOf,
  type BlobRef,
  type ChunkEntry,
  type SheetRootV2,
} from "./root";
import { WORKBOOK_SCHEMA, WORKBOOK_VERSION, type WorkbookDocument, type WorkbookSheet } from "./workbook";

export interface DocKeys {
  viewKey: string;
  editKey: string;
  editPubkey: string;
}

export function generateDocKeys(): DocKeys {
  const view = generateSecretKey();
  const edit = generateSecretKey();
  return { viewKey: bytesToHex(view), editKey: bytesToHex(edit), editPubkey: getPublicKey(edit) };
}

function conversationKeyForSecret(secretHex: string): Uint8Array {
  const secret = hexToBytes(secretHex);
  return nip44.v2.utils.getConversationKey(secret, getPublicKey(secret));
}

export function encryptWithSecret(plaintext: string, secretHex: string): string {
  return nip44.v2.encrypt(plaintext, conversationKeyForSecret(secretHex));
}

export function decryptWithSecret(ciphertext: string, secretHex: string): string {
  return nip44.v2.decrypt(ciphertext, conversationKeyForSecret(secretHex));
}

/** How one worksheet was last stored: its chunks and who holds them. Lets a save skip unchanged chunks. */
export type TabMemory = ChunkMemory[];

export interface BlossomContext {
  /** Servers to upload to. */
  servers: string[];
  /** How many of `servers` each blob is copied to. The app copies to all of them. */
  replicas?: number;
  /** Signs the upload authorization. Defaults to the sheet's own edit key. */
  signer?: FileSigner;
  /** Used once when the servers refuse `signer`'s key (some servers only take known accounts). */
  fallbackSigner?: FileSigner;
  /** What is known to be on Blossom for this sheet, by tab id. Read to skip unchanged chunks, updated after a save or load. */
  reuse?: Map<string, TabMemory>;
  env?: BlossomEnv;
  /** Root size above which chunk lists move into index blobs. Defaults to the 48 KB limit; for tests. */
  rootMaxBytes?: number;
}

/** Gives up shrinking chunks after this many 413s. */
const MAX_PLAN_ATTEMPTS = 8;

/**
 * Cuts every tab into chunks, uploads the chunks that changed in one batch (one authorization),
 * and returns a root that points at them. A 413 from a server shrinks the chunk limit and the tabs are cut again.
 */
async function buildBlossomRootFor(doc: WorkbookDocument, context: BlossomContext | undefined, editKey: string): Promise<SheetRootV2> {
  const servers = sanitizeServers(context?.servers ?? []);
  if (!context || servers.length === 0) throw new NoStorageServerError();
  const signer = context.signer ?? editKeySigner(editKey);
  const replicas = Math.max(1, context.replicas ?? MAX_REPLICAS);
  const needed = Math.min(replicas, servers.length);
  // A chunk is only reused if enough of the servers we are uploading to already hold it.
  const canReuse = (chunk: ChunkMemory) => servers.filter((url) => chunk.servers.includes(url)).length >= needed;
  const known = context.reuse;
  const upload = (frames: Uint8Array[]) =>
    uploadFrames(frames, { servers, signer, fallbackSigner: context.fallbackSigner, replicas, ...context.env });

  let plans: PlannedChunk[][] = [];
  for (let attempt = 1; ; attempt++) {
    const max = chunkLimitFor(servers);
    plans = [];
    for (const sheet of doc.sheets) plans.push(await planTab(sheet, { max, previous: known?.get(sheet.id), canReuse }));
    const pending = plans.flat().filter((chunk) => !chunk.reuse);
    try {
      const uploaded = await upload(pending.map((chunk) => chunk.frame as Uint8Array));
      pending.forEach((chunk, i) => {
        chunk.reuse = { ...chunkEntry(chunk, uploaded[i].ref), servers: uploaded[i].servers };
        chunk.frame = null;
      });
      break;
    } catch (error) {
      if (!(error instanceof PayloadTooLargeError) || attempt >= MAX_PLAN_ATTEMPTS) throw error;
      learnServerLimit(error.server, error.size);
      if (chunkLimitFor(servers) <= MIN_CHUNK_BYTES) throw error;
    }
  }

  const memory: TabMemory[] = plans.map((chunks) =>
    chunks.map((chunk) => {
      const held = chunk.reuse as ChunkMemory;
      // Position can move even when the content (and so the blob) did not.
      return { ...held, id: chunk.id, rowStart: chunk.rowStart, rowCount: chunk.rowCount, ...(chunk.runs ? { runs: chunk.runs } : {}) };
    }),
  );
  doc.sheets.forEach((sheet, index) => known?.set(sheet.id, memory[index]));
  return finishBlossomRoot(doc, memory, upload, context.rootMaxBytes);
}

/**
 * Builds the root once every chunk is stored. Chunk lists that would push the root over its size limit
 * move into tab-index blobs (only for sheets with hundreds of chunks, ~1 GB).
 */
async function finishBlossomRoot(
  doc: WorkbookDocument,
  memory: TabMemory[],
  upload: (frames: Uint8Array[]) => Promise<UploadedBlob[]>,
  rootMaxBytes?: number,
): Promise<SheetRootV2> {
  const holders = sanitizeServers(memory.flat().flatMap((chunk) => chunk.servers));
  const lists: (ChunkEntry[] | { index: BlobRef })[] = memory.map((tab) =>
    tab.map(({ id, ref, rowStart, rowCount, cells, runs }) => ({
      id,
      ref,
      rowStart,
      rowCount,
      ...(cells === undefined ? {} : { cells }),
      // Row ids per chunk: a merge reads row order from the root without downloading (collaborative sheets).
      ...(runs ? { runs } : {}),
    })),
  );
  const placeholder = { index: { x: "0".repeat(64), k: "0".repeat(64), n: 0, p: 0, c: 0, h: "0".repeat(64) } };
  const moved: number[] = [];
  const trial = [...lists];
  const bySize = lists.map((_, i) => i).sort((x, y) => memory[y].length - memory[x].length);
  const rootMax = rootMaxBytes ?? ROOT_MAX_BYTES;
  for (const tab of bySize) {
    if (rootSize(buildBlossomRoot(doc, trial, holders)) <= rootMax || memory[tab].length < 2) break;
    trial[tab] = placeholder;
    moved.push(tab);
  }
  if (moved.length > 0) {
    const frames = await Promise.all(moved.map(async (tab) => (await prepareTab({ chunks: lists[tab] }, FRAME_TYPE_TAB_INDEX)).frameBytes));
    const indexes = await upload(frames);
    moved.forEach((tab, i) => {
      lists[tab] = { index: indexes[i].ref };
      holders.push(...indexes[i].servers);
    });
  }
  return buildBlossomRoot(doc, lists, sanitizeServers(holders));
}

/** Bytes a sheet takes in storage: the root plus every encrypted blob it points at. */
export function storedBytesOf(root: SheetRootV2): number {
  let bytes = rootSize(root);
  for (const tab of root.tabs) {
    if (tab.blob) bytes += tab.blob.n;
    if (Array.isArray(tab.chunks)) for (const chunk of tab.chunks) bytes += chunk.ref.n;
    else if (tab.chunks) bytes += tab.chunks.index.n;
  }
  return bytes;
}

/** Uploads the document's chunks to Blossom and builds the signed sheet event pointing at them. */
export async function buildSheetEvent(params: {
  sheetId: string;
  document: WorkbookDocument;
  viewKey: string;
  editKey: string;
  createdAt?: number;
  blossom?: BlossomContext;
}): Promise<{ event: Event; root: SheetRootV2 }> {
  const root = await buildBlossomRootFor(params.document, params.blossom, params.editKey);
  return { event: sheetEventFromRoot(params, root), root };
}

/**
 * Uploads a collaborative sheet's chunks and returns its root, unsigned (collab/versions.ts signs and encrypts it as
 * the writer's version). Formulas are stored naming rows and columns by id, as v3 roots do.
 */
export async function buildCollabRoot(document: WorkbookDocument, blossom: BlossomContext | undefined, uploadKey: string): Promise<SheetRootV2> {
  const root = await buildBlossomRootFor(withFormulasById(document), blossom, uploadKey);
  root.refs = "id";
  root.v = ROOT_VERSION_COLLAB;
  return root;
}

/** A copy of the document whose formulas name rows and columns by id, as v3 roots store them (app: crypto.ts). */
export function withFormulasById(doc: WorkbookDocument): WorkbookDocument {
  const tabs = doc.sheets.map((sheet) => ({
    id: sheet.id,
    name: sheet.name,
    rows: new RunAxis(padRuns(sheet.rowIds ?? [], sheet.rowCount)),
    cols: new ArrayAxis(padCols(sheet.colIds, sheet.colCount)),
  }));
  return {
    ...doc,
    sheets: doc.sheets.map((sheet) => {
      let cells = sheet.cells;
      for (const [key, cell] of Object.entries(sheet.cells)) {
        if (!cell.formula) continue;
        if (cells === sheet.cells) cells = { ...sheet.cells };
        cells[key] = { ...cell, formula: formulaToIds(cell.formula.replace(/^=/, ""), { tabs, current: sheet.id }) };
      }
      return { ...sheet, cells, rowIds: padRuns(sheet.rowIds ?? [], sheet.rowCount), colIds: padCols(sheet.colIds, sheet.colCount) };
    }),
  };
}

/** Encrypts a finished root with the view key and signs it with the sheet's edit key. */
export function sheetEventFromRoot(params: { sheetId: string; viewKey: string; editKey: string; createdAt?: number }, root: SheetRootV2): Event {
  const template: EventTemplate = {
    kind: SHEET_KINDS.sheet,
    created_at: params.createdAt ?? Math.floor(Date.now() / 1000),
    tags: [
      ["d", params.sheetId],
      ["t", "formstr-sheet"],
      ["client", CLIENT_TAG],
      ["encrypted", "nip44"],
      ["v", String(ROOT_VERSION)],
      ["storage", storageOf(root)],
    ],
    content: encryptWithSecret(serializeRoot(root), params.viewKey),
  };
  return finalizeEvent(template, hexToBytes(params.editKey));
}

/** The decrypted root of a sheet event, or the v1 document for sheets stored inline before v2. */
export function readSheetEventContent(event: Pick<Event, "content">, viewKey: string): unknown {
  return JSON.parse(decryptWithSecret(event.content, viewKey));
}

/**
 * Reads a sheet event: v2 roots are expanded (their chunks downloaded), v1 events hold the workbook
 * itself. `maxCells`/`maxBytes` refuse (SheetTooLargeToOpenError) a sheet over that size before any
 * chunk is downloaded.
 */
export async function decodeSheetEvent(
  event: Pick<Event, "content">,
  viewKey: string,
  options: {
    fallbackTitle?: string;
    servers?: string[];
    reuse?: Map<string, TabMemory>;
    env?: BlossomEnv;
    limits?: { maxCells: number; maxBytes: number };
  } = {},
): Promise<{ doc: WorkbookDocument; root: SheetRootV2 | null }> {
  const parsed = readSheetEventContent(event, viewKey);
  if (!isSheetRootV2(parsed)) return { doc: normalizeWorkbook(parsed, options.fallbackTitle), root: null };
  if (options.limits) assertOpenable(parsed, options.limits);
  // The root names its own servers; the reader's list is a fallback.
  const doc = await parseRootV2(
    parsed,
    (ref, rootServers, type) => downloadTabBody(ref, [...rootServers, ...(options.servers ?? [])], options.env, type),
    (tabId, entries) => options.reuse?.set(tabId, entries.map((entry) => ({ ...entry, servers: parsed.servers }))),
  );
  return { doc: normalizeWorkbook(doc, options.fallbackTitle), root: parsed };
}

/** A NIP-09 deletion of the sheet event, signed with its edit key. */
export function buildSheetDeletionEvent(params: { sheetId: string; editKey: string; eventId?: string; createdAt?: number }): Event {
  const tags: string[][] = [["a", `${SHEET_KINDS.sheet}:${getPublicKey(hexToBytes(params.editKey))}:${params.sheetId}`]];
  if (params.eventId) tags.push(["e", params.eventId]);
  return finalizeEvent(
    { kind: 5, created_at: params.createdAt ?? Math.floor(Date.now() / 1000), tags, content: "Delete spreadsheet" },
    hexToBytes(params.editKey),
  );
}

/**
 * The canonical workbook, with defaults filled in. Only the current format is read; sheets still in
 * the app's pre-v2 FortuneSheet JSON throw UnsupportedSheetFormatError (the app upgrades them on open).
 */
export function normalizeWorkbook(input: unknown, fallbackTitle = "Untitled spreadsheet"): WorkbookDocument {
  const raw = (input ?? {}) as Partial<WorkbookDocument> & { sheets?: unknown };
  const sheets = Array.isArray(raw.sheets) ? (raw.sheets as Partial<WorkbookSheet>[]) : [];
  if (sheets.length === 0 || !sheets.every((sheet) => sheet && typeof sheet === "object" && "cells" in sheet)) {
    throw new UnsupportedSheetFormatError();
  }
  const tabs: WorkbookSheet[] = sheets.map((sheet, index) => ({
    ...sheet,
    id: typeof sheet.id === "string" && sheet.id ? sheet.id : `sheet-${index + 1}`,
    name: typeof sheet.name === "string" && sheet.name ? sheet.name : `Sheet ${index + 1}`,
    order: typeof sheet.order === "number" ? sheet.order : index,
    rowCount: typeof sheet.rowCount === "number" ? sheet.rowCount : 0,
    colCount: typeof sheet.colCount === "number" ? sheet.colCount : 0,
    cells: sheet.cells && typeof sheet.cells === "object" ? sheet.cells : {},
  }));
  const createdAt = typeof raw.createdAt === "number" ? raw.createdAt : Date.now();
  return {
    schema: WORKBOOK_SCHEMA,
    version: typeof raw.version === "number" ? raw.version : WORKBOOK_VERSION,
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title : fallbackTitle,
    activeSheetId: typeof raw.activeSheetId === "string" && tabs.some((tab) => tab.id === raw.activeSheetId) ? raw.activeSheetId : tabs[0].id,
    createdAt,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : createdAt,
    sheets: tabs,
  };
}
