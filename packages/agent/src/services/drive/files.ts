import { defaultNostrRuntime, relayManager, signerManager, type NostrSigner } from "@formstr/core";
import {
  createDriveKeyStatusCache,
  createFetchBlossomTransport,
  createRelayPoolStore,
  deleteFile,
  downloadFile,
  fetchFiles,
  isBlobLive,
  moveFileToPath,
  normalizeFolderPath,
  renameFile,
  uploadFile,
  type BlossomTransport,
  type DriveKeyring,
  type DriveKeyStatusCache,
  type FileEntry,
  type IdentitySigner,
  type RelayPoolLike,
  type RelayPoolStore,
} from "@formstr/drive-sdk";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";

/**
 * The user's Formstr Drive as drive.formstr.app sees it: entries are signed and encrypted with the
 * Drive Key. `./service` is the older format, signed by the identity key, which the app no longer reads.
 */

/** Offered, never picked: the server sees the user's account and upload times, so as in the Drive app the choice
 *  is theirs. The first ones that app lists, plus Formstr's own. */
export const SUGGESTED_DRIVE_SERVERS = [
  "https://nostr.download",
  "https://blossom.data.haus",
  "https://blossom.primal.net",
  "https://blossom.oxtr.dev",
  "https://blossom.formstr.app",
];

const SERVER_LIST_KIND = 10063; // BUD-03
const CLIENT = "formstr-mcp";
const READ_TIMEOUT_MS = 15_000;

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/** A failure the person can act on; tools turn `code` into the result's errorCode. */
export class DriveError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "DriveError";
  }
}

interface Session {
  source: NostrSigner;
  pubkey: string;
  relayKey: string;
  signer: IdentitySigner;
  store: RelayPoolStore;
  transport: BlossomTransport;
  keys: DriveKeyStatusCache;
}

function toDriveSigner(signer: NostrSigner): IdentitySigner {
  const { nip44Encrypt, nip44Decrypt } = signer;
  if (!nip44Encrypt || !nip44Decrypt) {
    throw new DriveError("The active signer does not support NIP-44, which Drive requires.", "NO_NIP44");
  }
  return {
    getPublicKey: () => signer.getPublicKey(),
    signEvent: (event) => signer.signEvent(event),
    nip44Encrypt: (pubkey, plaintext) => nip44Encrypt.call(signer, pubkey, plaintext),
    nip44Decrypt: (pubkey, ciphertext) => nip44Decrypt.call(signer, pubkey, ciphertext),
  };
}

/** One session per (signer instance, pubkey, relay set), as in `getKanbanSdk`. Keeps the Drive Key, so a remote
 *  signer is asked to decrypt it once rather than on every call. */
let cached: Session | null = null;

async function session(): Promise<Session> {
  const source = await signerManager.getSigner();
  const pubkey = await source.getPublicKey();
  const relays = relayManager.getRelaysForModule("drive");
  const relayKey = relays.join(",");
  if (cached && cached.source === source && cached.pubkey === pubkey && cached.relayKey === relayKey) return cached;

  const signer = toDriveSigner(source);
  // Core's pool, but the SDK's store on top: core's `publish` does not say whether any relay took the event.
  const store = createRelayPoolStore({ relays, pool: defaultNostrRuntime.pool as unknown as RelayPoolLike });
  cached = {
    source,
    pubkey,
    relayKey,
    signer,
    store,
    transport: createFetchBlossomTransport(),
    // The SDK's default 3 s settle wait is for stores whose EOSE only means "local cache replayed". This store
    // reports it once the relays have answered (or run out of time), so a long extra wait buys nothing.
    keys: createDriveKeyStatusCache({ store, signer, settleMs: 200, timeoutMs: 10_000 }),
  };
  return cached;
}

/** Drops the cached session. Call on logout, and from tests. */
export function resetDriveSession(): void {
  cached = null;
}

/** Never creates a Drive Key: a second one replaces the first and orphans every file under it. */
async function keyringOf(s: Session): Promise<DriveKeyring> {
  const status = await s.keys.get();
  if (status.kind === "ready") return status.keyring;
  if (status.kind === "empty-confirmed") {
    throw new DriveError(
      "This account has no Formstr Drive yet. Open https://drive.formstr.app once to set it up, then try again.",
      "NO_DRIVE",
    );
  }
  throw new DriveError(`Could not load this account's Drive Key: ${status.reason}`, "DRIVE_KEY_UNAVAILABLE");
}

function list(s: Session, keyring: DriveKeyring): Promise<FileEntry[]> {
  return new Promise((resolve, reject) => {
    let files: FileEntry[] = [];
    let settled = false;
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      queueMicrotask(() => handle.stop());
      action();
    };
    const timer = setTimeout(
      () => finish(() => reject(new DriveError("The relays did not answer in time.", "TIMEOUT"))),
      READ_TIMEOUT_MS,
    );
    const handle = fetchFiles({
      store: s.store,
      keyring,
      onFiles: (next) => {
        files = next;
      },
      onEose: () => finish(() => resolve(files)),
    });
  });
}

/** The user's preferred server: the first in their published list (kind 10063). Null when they have none. */
async function preferredServer(s: Session): Promise<string | null> {
  const newest = await new Promise<{ created_at: number; tags: string[][] } | null>((resolve) => {
    let best: { created_at: number; tags: string[][] } | null = null;
    const finish = () => {
      clearTimeout(timer);
      queueMicrotask(() => handle.unobserve());
      resolve(best);
    };
    const timer = setTimeout(finish, READ_TIMEOUT_MS);
    const handle = s.store.observe([{ kinds: [SERVER_LIST_KIND], authors: [s.pubkey] }], {
      onEvent: (event) => {
        if (!best || event.created_at > best.created_at) best = event;
      },
      onEose: finish,
    });
  });
  const first = newest?.tags.find((t) => t[0] === "server" && /^https?:\/\/\S+$/.test(t[1] ?? ""));
  return first ? trimSlash(first[1]) : null;
}

/** Where a file sits. Entries written by other clients may have no path; the app shows those at the root. */
export function folderOf(file: FileEntry): string {
  return normalizeFolderPath(file.folderPath ?? "/");
}

export async function listDriveFiles(): Promise<FileEntry[]> {
  const s = await session();
  return list(s, await keyringOf(s));
}

export interface UploadInput {
  bytes: Uint8Array;
  name: string;
  type: string;
  folder?: string;
  /** Upload here instead of to the user's preferred server. */
  server?: string;
}

export interface UploadOutcome {
  name: string;
  folder: string;
  size: number;
  servers: string[];
  /** True when the same bytes were already in that folder, so nothing was uploaded. */
  alreadyThere: boolean;
  relaysAccepted: number;
  relaysTotal: number;
}

/** Encrypts and uploads a file, then lists it in the drive. Throws unless a server and a relay both took it. */
export async function uploadDriveFile(input: UploadInput): Promise<UploadOutcome> {
  const s = await session();
  const keyring = await keyringOf(s);
  const folder = normalizeFolderPath(input.folder ?? "/");
  const inFolder = (await list(s, keyring)).filter((f) => folderOf(f) === folder);

  const hash = bytesToHex(sha256(input.bytes));
  const same = inFolder.find(
    (f) =>
      f.unencryptedFileHash === hash &&
      (!input.server || f.servers.some((url) => trimSlash(url) === trimSlash(input.server!))),
  );
  if (same && (await isBlobLive(same, s.transport))) {
    return { name: same.name, folder, size: same.size, servers: same.servers, alreadyThere: true, relaysAccepted: 0, relaysTotal: 0 };
  }
  // Files are addressed by name, so a second one with the same name could be neither fetched nor renamed.
  if (inFolder.some((f) => f.name === input.name)) {
    throw new DriveError(
      `A different file named "${input.name}" is already in ${folder}. Pass another "name" or "folder".`,
      "NAME_TAKEN",
    );
  }

  const server = input.server ? trimSlash(input.server) : await preferredServer(s);
  if (!server) {
    throw new DriveError(
      `This account has not chosen a storage server. Ask the user which to use and pass it as "server", e.g. ${SUGGESTED_DRIVE_SERVERS.join(", ")} (the last one needs a paid account).`,
      "NO_SERVER",
    );
  }

  const result = await uploadFile(
    input.bytes,
    {
      name: input.name,
      type: input.type,
      parent: "",
      folder,
      // One server, no fallback: a failure should be visible, not send the file somewhere the user never chose.
      servers: [server],
      client: CLIENT,
    },
    { store: s.store, keyring, signer: s.signer, transport: s.transport },
  );
  return {
    name: input.name,
    folder,
    size: input.bytes.byteLength,
    servers: result.upload.landed,
    alreadyThere: false,
    relaysAccepted: result.publishResult.accepted,
    relaysTotal: result.publishResult.total,
  };
}

/** Downloads and decrypts a file; the SDK checks it against its recorded hash. */
export async function downloadDriveFile(file: FileEntry): Promise<Uint8Array> {
  const s = await session();
  const blob = await downloadFile(file, { transport: s.transport, signer: s.signer });
  return new Uint8Array(await blob.arrayBuffer());
}

export async function renameDriveFile(file: FileEntry, name: string): Promise<void> {
  const s = await session();
  await renameFile(file, name, { store: s.store, keyring: await keyringOf(s), client: CLIENT });
}

export async function moveDriveFile(file: FileEntry, folder: string): Promise<void> {
  const s = await session();
  await moveFileToPath(file, folder, { store: s.store, keyring: await keyringOf(s), client: CLIENT });
}

/** Takes a file out of the drive and leaves its encrypted blob on the server: another entry may use the same
 *  blob, and deleting it cannot be undone. */
export async function removeDriveFile(file: FileEntry): Promise<void> {
  const s = await session();
  const { delete: _delete, ...transport } = s.transport;
  await deleteFile(
    file,
    { store: s.store, keyring: await keyringOf(s), signer: s.signer, transport, client: CLIENT },
    { stillReferenced: new Set() },
  );
}
