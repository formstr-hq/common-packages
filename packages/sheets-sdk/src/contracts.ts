import type { Event, EventTemplate, Filter } from "nostr-tools";

/**
 * Structural signer contract, identical to `@formstr/kanban-sdk`'s `KanbanSigner` and
 * `@formstr/calendar-sdk`'s `CalendarSigner`, so one signer object satisfies every formstr SDK.
 * NIP-44 is required: library entries and grants are encrypted to their owner.
 */
export interface SheetsSigner {
  getPublicKey(): Promise<string>;
  signEvent(event: EventTemplate): Promise<Event>;
  nip44Encrypt(pubkey: string, plaintext: string): Promise<string>;
  nip44Decrypt(pubkey: string, ciphertext: string): Promise<string>;
}

export interface SubscriptionHandle {
  unsub(): void;
}

/** Every byte of relay I/O in the SDK goes through this (same contract as kanban-sdk and calendar-sdk). */
export interface NostrRuntime {
  querySync(relays: string[], filter: Filter, timeoutMs?: number): Promise<Event[]>;
  subscribe(
    relays: string[],
    filters: Filter[],
    options?: { onEvent?: (event: Event) => void; onEose?: () => void },
  ): SubscriptionHandle;
  publish(relays: string[], event: Event, timeoutMs?: number): Promise<void>;
  dispose?(): void;
}

/** Per-instance context threaded through every service call. */
export interface SheetsCtx {
  /** Resolves the configured signer or throws `SignerRequiredError`. */
  getSigner(): Promise<SheetsSigner>;
  hasSigner: boolean;
  runtime: NostrRuntime;
  relays: string[];
  /** Blossom servers to upload to. Unset: the user's kind 10063 list minus the ones they unticked in the app. */
  servers?: string[];
  /** HTTP for Blossom. Defaults to the global fetch. */
  fetch: typeof fetch;
  /** Chunks already on Blossom, per sheet coordinate and tab id, so a save re-uploads only what changed. */
  reuse: Map<string, Map<string, import("./format/chunks").ChunkMemory[]>>;
  /** Who this instance writes each collaborative sheet as (author key and attestation), by sheet coordinate. */
  writers: Map<string, import("./services/collab").Writer>;
}

export class SignerRequiredError extends Error {
  constructor(operation: string) {
    super(`${operation} requires a signer — construct the SDK with one: new SheetsSDK({ signer })`);
    this.name = "SignerRequiredError";
  }
}

export class SheetNotFoundError extends Error {
  constructor(ref: string) {
    super(`Sheet not found: ${ref}`);
    this.name = "SheetNotFoundError";
  }
}

/** The sheet was opened with its view key only (a viewer grant or a view link). */
export class ReadOnlySheetError extends Error {
  constructor(title: string) {
    super(`"${title}" is read-only for you: you hold its view key, not its edit key.`);
    this.name = "ReadOnlySheetError";
  }
}

/** Sheets written by the app before its 2025 storage format (FortuneSheet JSON). Opening them once in the app upgrades them. */
export class UnsupportedSheetFormatError extends Error {
  constructor() {
    super("This sheet is in an old storage format. Open it once in Formstr Sheets to upgrade it, then try again.");
    this.name = "UnsupportedSheetFormatError";
  }
}
