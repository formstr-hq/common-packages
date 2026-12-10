// Collaborative sheets (every sheet the app makes now; the app's docs/collaboration.md is the contract).
//
// Each writer keeps their own version of the sheet (kind 33460, tagged with the sheet's address): the owner signs
// theirs with the sheet's anchor key, everyone else with a per-sheet author key that their account vouches for (an
// attestation inside the version). The owner's roster (kind 33463) says who may write. Reading a sheet merges every
// accepted version (collab/docMerge.ts); saving stamps what this edit changed and publishes this writer's version.
//
// The author key of a person who is not the owner is kept inside their own version, NIP-44 encrypted by their account
// to itself (`wk`): no one else can read it, and it comes back on any machine with the same account, so an SDK user
// keeps one version per sheet instead of starting a new one on every run.

import type { Event } from "nostr-tools";

import { KIND_SHEET } from "../constants";
import { ReadOnlySheetError, type SheetsCtx, type SheetsSigner } from "../contracts";
import { canonicalJson } from "../format/codec";
import { decryptWithSecret } from "../format/sheetEvent";
import { idLookup } from "../collab/order";
import { legacyRows, mintRows, newDeviceTag, padCols, padRuns, rowCountOf, type RowRun } from "../format/ids";
import type { WorkbookCell, WorkbookDocument, WorkbookSheet } from "../format/workbook";
import { HybridClock, type Stamp } from "../collab/hlc";
import { mergeDocuments } from "../collab/docMerge";
import { isTombstone } from "../collab/rules";
import {
  KIND_ROSTER,
  attestAsPerson,
  attestWithLink,
  coordinateOf,
  currentRoster,
  latestAccepted,
  lockedOut,
  newAuthorKey,
  publicKeyOf,
  type Roster,
  type SheetKeys,
  type Version,
} from "../collab/versions";
import type { LibraryEntry } from "../types";

export class AccessRemovedError extends Error {
  constructor(title: string) {
    super(`The owner removed your access to "${title}".`);
    this.name = "AccessRemovedError";
  }
}

export function isCollab(entry: Pick<LibraryEntry, "collab">): boolean {
  return !!entry.collab;
}

export function sheetKeysOf(entry: Pick<LibraryEntry, "id" | "editPubkey" | "viewKey" | "collab">): SheetKeys {
  const viewKeys: Record<number, string> = {};
  for (const [epoch, key] of Object.entries(entry.collab?.viewKeys ?? {})) viewKeys[Number(epoch)] = key;
  viewKeys[entry.collab?.epoch ?? 1] = entry.viewKey;
  return { sheetId: entry.id, anchor: entry.editPubkey, viewKeys };
}

/** May this person change the sheet? The owner, editors, and holders of an edit link. */
export function canWrite(entry: Pick<LibraryEntry, "editKey" | "collab" | "role">): boolean {
  if (entry.editKey) return true;
  if (!entry.collab) return false;
  return entry.role === "editor" || !!entry.collab.linkWriteKey;
}

// ---- reading -------------------------------------------------------------------------------------------------------

export interface CollabState {
  roster: Roster | null;
  /** The newest accepted version of each writer. */
  versions: Version[];
  /** A newer roster exists that we cannot read: we were removed. */
  lockedOut: boolean;
  /** When the newest roster was published (seconds; 0 for none): the next one must be later, or relays may keep this one. */
  rosterAt: number;
}

export async function fetchCollabState(ctx: SheetsCtx, relays: string[], entry: LibraryEntry, timeoutMs = 7000): Promise<CollabState> {
  const keys = sheetKeysOf(entry);
  const [rosters, byAddress, byAnchor] = await Promise.all([
    ctx.runtime.querySync(relays, { kinds: [KIND_ROSTER], authors: [keys.anchor], "#d": [keys.sheetId] }, timeoutMs),
    ctx.runtime.querySync(relays, { kinds: [KIND_SHEET], "#a": [coordinateOf(keys.anchor, keys.sheetId)] }, timeoutMs),
    ctx.runtime.querySync(relays, { kinds: [KIND_SHEET], authors: [keys.anchor], "#d": [keys.sheetId] }, timeoutMs),
  ]);
  const roster = currentRoster(rosters, keys)?.roster ?? null;
  const events = [...new Map([...byAddress, ...byAnchor].map((event) => [event.id, event])).values()];
  return { roster, versions: latestAccepted(events, keys, roster), lockedOut: lockedOut(rosters, keys), rosterAt: Math.max(0, ...rosters.map((event) => event.created_at)) };
}

/** Every version merged into one document; deterministic whatever order the relays returned them in. */
export function mergeAll(docs: WorkbookDocument[]): WorkbookDocument {
  return docs.reduce((merged, doc) => mergeDocuments(merged, doc));
}

/** What the caller sees: the merged document without tombstones (cleared cells stay cleared). */
export function visibleCopy(doc: WorkbookDocument): WorkbookDocument {
  const copy = structuredClone(doc);
  for (const sheet of copy.sheets) {
    for (const [key, cell] of Object.entries(sheet.cells)) if (isTombstone(cell)) delete sheet.cells[key];
  }
  return copy;
}

// ---- my writer identity ---------------------------------------------------------------------------------------------

export interface Writer {
  /** Signs my version (the anchor key for the owner, my author key otherwise). */
  secret: string;
  /** Vouches for the author key (none for the owner). */
  attestation?: Event;
  /** The author key encrypted by my account to itself, stored in my version so it can be found again. */
  wk?: string;
}

/** The version this account wrote (attested by it), with its author key read back from `wk`. */
async function recoverWriter(signer: SheetsSigner, me: string, entry: LibraryEntry, versions: Version[]): Promise<Writer | null> {
  const keys = sheetKeysOf(entry);
  for (const version of versions) {
    if (version.attestedBy !== me) continue;
    try {
      const raw = JSON.parse(decryptWithSecret(version.event.content, keys.viewKeys[version.epoch])) as { wk?: unknown; author?: Event };
      if (typeof raw.wk !== "string" || !raw.author) continue;
      const secret = await signer.nip44Decrypt(me, raw.wk);
      if (publicKeyOf(secret) !== version.author) continue;
      return { secret, attestation: raw.author, wk: raw.wk };
    } catch {
      // Not readable: look further, or make a new author key.
    }
  }
  return null;
}

/**
 * Who this SDK writes the sheet as. The owner writes with the anchor key. A person finds their author key in their own
 * version, or makes one and vouches for it (one signature). An edit link without an account vouches with the link's
 * write key; that author key lives as long as the SDK instance.
 */
export async function writerFor(ctx: SheetsCtx, entry: LibraryEntry, versions: Version[]): Promise<Writer> {
  if (entry.editKey) return { secret: entry.editKey };
  const known = ctx.writers.get(entry.coordinate);
  if (known) return known;
  let writer: Writer | null = null;
  // From an edit link: write as the link (the roster lets the link write, not this account by name).
  const byLink = entry.source === "link" && !!entry.collab?.linkWriteKey;
  if (!byLink && ctx.hasSigner && entry.role === "editor") {
    const signer = await ctx.getSigner();
    const me = await signer.getPublicKey();
    writer = await recoverWriter(signer, me, entry, versions);
    if (!writer) {
      const secret = newAuthorKey();
      const author = publicKeyOf(secret);
      writer = { secret, attestation: await attestAsPerson(signer, entry.id, author), wk: await signer.nip44Encrypt(me, secret) };
    }
  } else if (entry.collab?.linkWriteKey) {
    const secret = newAuthorKey();
    writer = { secret, attestation: attestWithLink(entry.collab.linkWriteKey, entry.id, publicKeyOf(secret)) };
  }
  if (!writer) throw new ReadOnlySheetError(entry.title);
  ctx.writers.set(entry.coordinate, writer);
  return writer;
}

/** My own version among the accepted ones (to save strictly after it). */
export function ownVersion(entry: LibraryEntry, versions: Version[], writer: Writer): Version | undefined {
  const author = entry.editKey ? entry.editPubkey : publicKeyOf(writer.secret);
  return versions.find((version) => version.author === author);
}

// ---- stamping an edit ------------------------------------------------------------------------------------------------

const TAB_FIELDS = ["name", "color", "hidden", "order", "showGridLines"] as const;
const LAYOUT_FIELDS = ["columnWidths", "rowHeights", "hiddenRows", "hiddenColumns", "frozen", "conditionalFormats", "filter", "merges", "borders", "images"] as const;
const PER_ENTRY = { columnWidths: "w", rowHeights: "h", hiddenRows: "hr", hiddenColumns: "hc" } as const;

/** The newest stamp anywhere in the document: a clock that has seen it stamps this edit later than all of it. */
function newestStamp(doc: WorkbookDocument): Stamp {
  let newest = "";
  const see = (stamp: unknown) => {
    if (typeof stamp === "string" && stamp > newest) newest = stamp;
  };
  see(doc.collab?.stamps?.title);
  for (const stamp of Object.values(doc.collab?.stamps?.deletedTabs ?? {})) see(stamp);
  for (const sheet of doc.sheets) {
    for (const cell of Object.values(sheet.cells)) see(cell.t);
    for (const stamp of Object.values(sheet.st ?? {})) see(stamp);
    for (const stamp of Object.values(sheet.lt ?? {})) see(stamp);
    for (const [, stamp] of Object.values(sheet.seq?.rows?.o ?? {})) see(stamp);
    for (const [, stamp] of Object.values(sheet.seq?.cols?.o ?? {})) see(stamp);
  }
  return newest;
}

/** What a cell holds, for telling an edit from a recalculation: a formula's computed value is not part of it. */
function content(cell: WorkbookCell | undefined): string {
  if (!cell || isTombstone(cell)) return "";
  const { t: _t, ...rest } = cell;
  void _t;
  if (rest.formula) {
    delete rest.value;
    delete rest.type;
    delete rest.display;
  }
  return canonicalJson(rest);
}

/**
 * Rows written past the ones with ids get ids of their own now, placed after the last of them (as the app does when
 * someone types below the last row). Without them their position would name them, and two people appending at once
 * would write into the same row.
 */
function mintRowsFor(sheet: WorkbookSheet, stamp: () => Stamp): void {
  const ids = sheet.rowIds ?? legacyRows(0, 0);
  const have = rowCountOf(ids);
  let lastUsed = -1;
  for (const key of Object.keys(sheet.cells)) lastUsed = Math.max(lastUsed, Number(key.slice(0, key.indexOf(":"))));
  const missing = lastUsed + 1 - have;
  if (missing <= 0 || !sheet.rowIds) return;
  const tag = newDeviceTag();
  const last = ids[ids.length - 1];
  const after = last ? `${last[0]}.${last[1] + last[2] - 1}` : "";
  const seq = structuredClone(sheet.seq ?? {});
  (seq.rows ??= { o: {}, d: [] }).o[`${tag}.0`] = [after, stamp()];
  sheet.seq = seq;
  sheet.rowIds = [...ids.map((run) => [...run] as RowRun), ...mintRows(tag, 0, missing)];
}

/**
 * `edited` with every change since `base` stamped: changed cells get a new stamp, cleared cells become tombstones,
 * changed tab properties, layout entries and the title are stamped, removed tabs are recorded as deleted. Everything
 * unchanged keeps its stamp, so it does not override anyone's newer edit when versions merge.
 */
export function stampChanges(base: WorkbookDocument, edited: WorkbookDocument): WorkbookDocument {
  const clock = new HybridClock(newDeviceTag());
  clock.observe(newestStamp(base));
  const next = () => clock.next();
  const out = structuredClone(edited);
  const baseTabs = new Map(base.sheets.map((sheet) => [sheet.id, sheet]));

  const stamps = { ...(base.collab?.stamps ?? {}) };
  if (out.title !== base.title) stamps.title = next();
  const kept = new Set(out.sheets.map((sheet) => sheet.id));
  for (const sheet of base.sheets) if (!kept.has(sheet.id)) stamps.deletedTabs = { ...(stamps.deletedTabs ?? {}), [sheet.id]: next() };
  out.collab = { ...(base.collab ?? {}), ...(Object.keys(stamps).length ? { stamps } : {}) };

  for (const sheet of out.sheets) {
    const before = baseTabs.get(sheet.id);
    const st: Record<string, Stamp> = { ...(before?.st ?? {}) };
    for (const field of TAB_FIELDS) {
      if (before ? canonicalJson(before[field] ?? null) !== canonicalJson(sheet[field] ?? null) : sheet[field] !== undefined) st[field] = next();
    }
    if (Object.keys(st).length) sheet.st = st;

    // Cells, by position: the SDK does not insert or delete rows or columns, so positions match the base.
    const cells: Record<string, WorkbookCell> = {};
    const old = before?.cells ?? {};
    for (const key of new Set([...Object.keys(old), ...Object.keys(sheet.cells)])) {
      const was = old[key];
      const now = sheet.cells[key];
      if (content(was) === content(now)) {
        if (now) cells[key] = was?.t !== undefined ? { ...now, t: was.t } : now;
        else if (was) cells[key] = was; // a tombstone stays
        continue;
      }
      cells[key] = now ? { ...withoutT(now), t: next() } : { t: next() };
    }
    sheet.cells = cells;
    mintRowsFor(sheet, next);

    // Layout: sizes and hidden flags per column/row id, the rest per key (as the app stamps them).
    const lt: Record<string, Stamp> = { ...(before?.lt ?? {}) };
    const cols = padCols(sheet.colIds, sheet.colCount);
    const rowId = idLookup(padRuns(sheet.rowIds ?? [], sheet.rowCount));
    for (const field of LAYOUT_FIELDS) {
      const was = before?.[field];
      const now = sheet[field];
      if (canonicalJson(was ?? null) === canonicalJson(now ?? null)) continue;
      if (field in PER_ENTRY) {
        const prefix = PER_ENTRY[field as keyof typeof PER_ENTRY];
        const idOf = (index: number) => (field === "columnWidths" || field === "hiddenColumns" ? cols[index] : rowId(index));
        for (const index of changedEntries(was, now)) {
          const id = idOf(index);
          if (id) lt[`${prefix}:${id}`] = next();
        }
      } else {
        lt[field] = next();
      }
    }
    if (Object.keys(lt).length) sheet.lt = lt;
  }
  return out;
}

function withoutT(cell: WorkbookCell): WorkbookCell {
  const { t: _t, ...rest } = cell;
  void _t;
  return rest;
}

/** Indexes whose entry differs between two sizes maps (`{index: px}`) or two hidden lists (`[index]`). */
function changedEntries(was: unknown, now: unknown): number[] {
  if (Array.isArray(was) || Array.isArray(now)) {
    const a = new Set((was as number[] | undefined) ?? []);
    const b = new Set((now as number[] | undefined) ?? []);
    return [...[...a].filter((index) => !b.has(index)), ...[...b].filter((index) => !a.has(index))];
  }
  const a = (was ?? {}) as Record<string, unknown>;
  const b = (now ?? {}) as Record<string, unknown>;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((key) => a[key] !== b[key]).map(Number);
}
