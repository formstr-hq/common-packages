import {
  createFileMetadata,
  driveKeyEntry,
} from "@formstr/drive-sdk";
import { finalizeEvent, getPublicKey, matchFilter, nip44, type Event, type EventTemplate, type Filter } from "nostr-tools";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const RELAYS = ["wss://one.example", "wss://two.example"];

const state = vi.hoisted(() => ({ signer: null as unknown, pool: null as unknown }));
vi.mock("@formstr/core", () => ({
  signerManager: { getSigner: async () => state.signer },
  relayManager: { getRelaysForModule: () => ["wss://one.example", "wss://two.example"] },
  defaultNostrRuntime: { get pool() { return state.pool; } },
}));

import {
  DriveError,
  downloadDriveFile,
  folderOf,
  listDriveFiles,
  moveDriveFile,
  removeDriveFile,
  renameDriveFile,
  resetDriveSession,
  uploadDriveFile,
} from "../src/services/drive/files";

const SECRET = new Uint8Array(32).fill(7);
const PUBKEY = getPublicKey(SECRET);
const conv = (peer: string) => nip44.v2.utils.getConversationKey(SECRET, peer);
const decrypt = vi.fn(async (peer: string, text: string) => nip44.v2.decrypt(text, conv(peer)));
const signer = {
  getPublicKey: async () => PUBKEY,
  signEvent: async (e: EventTemplate) => finalizeEvent(e, SECRET),
  nip44Encrypt: async (peer: string, text: string) => nip44.v2.encrypt(text, conv(peer)),
  nip44Decrypt: decrypt,
};

/** Relays as one shared event list. */
let events: Event[];
let accepting: boolean;
const pool = {
  seenOn: new Map<string, Set<{ url: string }>>(),
  subscribeMany(_r: string[], filter: Filter, p: { onevent(e: Event): void; oneose?(): void }) {
    queueMicrotask(() => {
      for (const e of events.filter((x) => matchFilter(filter, x))) {
        pool.seenOn.set(e.id, new Set(RELAYS.map((url) => ({ url }))));
        p.onevent(e);
      }
      p.oneose?.();
    });
    return { close() {} };
  },
  publish(relays: string[], e: Event) {
    if (accepting) events.push(e);
    return relays.map(() => (accepting ? Promise.resolve("") : Promise.reject(new Error("blocked"))));
  },
  close() {},
};

/** Blossom servers; `refuse` maps a server to the reason it turns uploads down. */
let blobs: Map<string, Uint8Array>;
let refuse: Record<string, string>;
let calls: string[];
async function fakeFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
  const { origin, pathname } = new URL(String(url));
  const method = init.method ?? "GET";
  calls.push(`${method} ${origin}`);
  if (pathname === "/upload") {
    if (refuse[origin]) return new Response(null, { status: 403, headers: { "X-Reason": refuse[origin] } });
    if (method === "PUT") {
      blobs.set(origin + "/" + new Headers(init.headers).get("X-SHA-256"), new Uint8Array(init.body as Uint8Array));
    }
    return new Response(null, { status: 200 });
  }
  const blob = blobs.get(origin + pathname);
  return blob ? new Response(method === "HEAD" ? null : (blob as BodyInit)) : new Response(null, { status: 404 });
}

const driveKey = driveKeyEntry("05".repeat(32));

/** The Drive Key as the app stores it: at d=0:<pubkey>, encrypted to the identity itself. */
function seedDriveKey(): void {
  events.push(
    finalizeEvent(
      {
        kind: 34578,
        created_at: 1000,
        tags: [["d", `0:${PUBKEY}`]],
        content: nip44.v2.encrypt(JSON.stringify({ encryptionKey: driveKey.secretKeyHex }), conv(PUBKEY)),
      },
      SECRET,
    ),
  );
}

const bytes = new TextEncoder().encode("hello drive");
const upload = (extra = {}) => uploadDriveFile({ bytes, name: "a.txt", type: "text/plain", server: "https://one.example", ...extra });
/** The decrypted payload of the newest file event, i.e. what drive.formstr.app parses. */
const payload = () => {
  const e = events.filter((x) => x.pubkey === driveKey.publicKey && x.kind === 34578).at(-1)!;
  return JSON.parse(nip44.v2.decrypt(e.content, driveKey.conversationKey));
};

beforeEach(() => {
  events = [];
  accepting = true;
  blobs = new Map();
  refuse = {};
  calls = [];
  decrypt.mockClear();
  state.signer = signer;
  state.pool = pool;
  resetDriveSession();
  vi.stubGlobal("fetch", fakeFetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("drive files", () => {
  it("uploads ciphertext in the shape the Drive app lists, and reads it back", async () => {
    seedDriveKey();
    const out = await upload({ folder: "work/", server: "https://blossom.formstr.app/" });
    expect(out).toMatchObject({ folder: "/work", servers: ["https://blossom.formstr.app"], relaysAccepted: 2, relaysTotal: 2 });

    // The app drops an entry without `id` and lists by `folder`.
    const written = payload();
    expect(written).toMatchObject({ name: "a.txt", folder: "/work", server: "https://blossom.formstr.app" });
    expect(written.id).toBe(events.at(-1)!.tags.find((t) => t[0] === "d")![1]);

    const [stored] = [...blobs.values()];
    expect(new TextDecoder().decode(stored)).not.toContain("hello");

    const [file] = await listDriveFiles();
    expect(folderOf(file)).toBe("/work");
    expect(await downloadDriveFile(file)).toEqual(bytes);
  });

  it("asks the signer for the Drive Key once, not on every call", async () => {
    seedDriveKey();
    await upload();
    await listDriveFiles();
    await listDriveFiles();
    expect(decrypt).toHaveBeenCalledTimes(1);
  });

  it("uses the user's preferred server, and asks when there is none", async () => {
    seedDriveKey();
    await expect(uploadDriveFile({ bytes, name: "a.txt", type: "text/plain" })).rejects.toMatchObject({ code: "NO_SERVER" });
    expect(calls).toEqual([]);
    events.push(finalizeEvent({ kind: 10063, created_at: 1, tags: [["server", "https://mine.example/"], ["server", "https://second.example"]], content: "" }, SECRET));
    expect((await uploadDriveFile({ bytes, name: "b.txt", type: "text/plain" })).servers).toEqual(["https://mine.example"]);
    refuse["https://mine.example"] = "full";
    await expect(uploadDriveFile({ bytes, name: "c.txt", type: "text/plain", folder: "/c" })).rejects.toThrow("full");
    expect(calls.some((c) => c.includes("second.example"))).toBe(false);
  });

  it("never falls back from a server named explicitly, and says why it refused", async () => {
    seedDriveKey();
    refuse["https://blossom.formstr.app"] = "unpaid";
    await expect(upload({ server: "https://blossom.formstr.app" })).rejects.toThrow("unpaid");
    expect(calls.every((c) => c.endsWith("https://blossom.formstr.app"))).toBe(true);
    expect(await listDriveFiles()).toEqual([]);
  });

  it("fails when no relay takes the entry", async () => {
    seedDriveKey();
    accepting = false;
    await expect(upload()).rejects.toThrow("No relay accepted");
  });

  it("does not upload the same bytes to the same folder twice, nor reuse a taken name", async () => {
    seedDriveKey();
    await upload();
    const puts = () => calls.filter((c) => c.startsWith("PUT")).length;
    expect(await upload({ name: "copy.txt" })).toMatchObject({ alreadyThere: true, name: "a.txt" });
    expect(puts()).toBe(1);
    await expect(uploadDriveFile({ bytes: new Uint8Array([1]), name: "a.txt", type: "text/plain" })).rejects.toMatchObject({ code: "NAME_TAKEN" });
    expect(await upload({ folder: "/other" })).toMatchObject({ alreadyThere: false });
    blobs.clear(); // the server lost it: a listed entry is no reason to skip the upload
    expect(await upload({ name: "again.txt" })).toMatchObject({ alreadyThere: false });
  });

  it("never creates a Drive Key", async () => {
    vi.useFakeTimers(); // proving a key is absent means waiting the relays out
    try {
      for (const attempt of [listDriveFiles, upload]) {
        const failed = attempt().catch((e) => e);
        await vi.advanceTimersByTimeAsync(60_000);
        const err = await failed;
        expect(err).toBeInstanceOf(DriveError);
        expect(["NO_DRIVE", "DRIVE_KEY_UNAVAILABLE"]).toContain(err.code);
      }
    } finally {
      vi.useRealTimers();
    }
    expect(events).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("renames, moves and removes; removing keeps the blob", async () => {
    seedDriveKey();
    await upload();
    await renameDriveFile((await listDriveFiles())[0], "b.txt");
    await moveDriveFile((await listDriveFiles())[0], "/done/");
    const [file] = await listDriveFiles();
    expect([file.name, folderOf(file)]).toEqual(["b.txt", "/done"]);
    await removeDriveFile(file);
    expect(await listDriveFiles()).toEqual([]);
    expect(blobs.size).toBe(1);
    expect(calls.some((c) => c.startsWith("DELETE"))).toBe(false);
  });

  it("shows an entry without a folder at the root", async () => {
    seedDriveKey();
    await upload();
    const { folder: _f, id: _i, ...old } = payload();
    const keyring = { active: driveKey, previous: [] };
    const base = createFileMetadata({ ...old, keyring, d: "old1", createdAt: 1 });
    events = events.filter((e) => e.pubkey !== driveKey.publicKey);
    events.push(
      finalizeEvent(
        { kind: 34578, created_at: 1, tags: base.event.tags, content: nip44.v2.encrypt(JSON.stringify(old), driveKey.conversationKey) },
        new Uint8Array(32).fill(5),
      ),
    );
    resetDriveSession();
    expect((await listDriveFiles()).map(folderOf)).toEqual(["/"]);
  });
});
