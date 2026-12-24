import { signerManager, nostrRuntime, nip44SelfEncrypt, nip44SelfDecrypt } from "@formstr/core";
import type { Event } from "nostr-tools";
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@formstr/core", () => ({
  signerManager: { getSigner: vi.fn() },
  nostrRuntime: { publish: vi.fn(), fetchOne: vi.fn(), querySync: vi.fn() },
  relayManager: { getRelaysForModule: vi.fn(() => ["wss://relay.test"]) },
  nip44SelfEncrypt: vi.fn(),
  nip44SelfDecrypt: vi.fn(),
  // Real-ish nkeys: encode "viewKey:editKey?" so tests can assert round-trips.
  encodeNKeys: vi.fn((obj: Record<string, string>) => `nkeys1${Object.values(obj).join(".")}`),
  decodeNKeys: vi.fn((s: string) => {
    const [vk, ek] = s.replace(/^nkeys1/, "").split(".");
    return ek ? { viewKey: vk, editKey: ek } : { viewKey: vk };
  }),
  LocalSigner: class {
    nip44Encrypt = vi.fn();
    nip44Decrypt = vi.fn();
    getPublicKey = vi.fn();
  },
}));

import {
  savePage,
  fetchMyPages,
  fetchPage,
  deletePage,
  sharePage,
  fetchSharedList,
  addSharedPage,
  fetchDocTags,
  setDocTags,
  setDocTitle,
  saveDocMetadata,
  fetchAllDocMetadata,
  enableGroupSharing,
  fetchRoster,
} from "./service";
import { PAGES_KINDS } from "./types";
import { collabRoom, rosterDTag } from "./sharedDoc";
import { pubkeyFromHex } from "./viewKey";

const OWNER = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const mockSigner = {
  getPublicKey: vi.fn().mockResolvedValue(OWNER),
  signEvent: vi
    .fn()
    .mockImplementation((e: any) =>
      Promise.resolve({ ...e, id: "eid", sig: "sig", pubkey: OWNER }),
    ),
};

beforeEach(() => {
  vi.clearAllMocks();
  (signerManager.getSigner as any).mockResolvedValue(mockSigner);
  (nostrRuntime.publish as any).mockResolvedValue(undefined);
  (nostrRuntime.querySync as any).mockResolvedValue([]);
  (nostrRuntime.fetchOne as any).mockResolvedValue(null);
  // Owner self-encryption passes the user's signer; viewKey encryption (via
  // encryptWithViewKey → a LocalSigner) passes a different signer. Discriminate
  // so tests can assert which path produced the ciphertext.
  (nip44SelfEncrypt as any).mockImplementation((signer: unknown) =>
    Promise.resolve(signer === mockSigner ? "owner-enc" : "vk-enc"),
  );
  (nip44SelfDecrypt as any).mockResolvedValue("# Hello\n\nbody");
});

describe("savePage — wire format", () => {
  it("publishes a new doc as kind-33458 with ONLY a d tag (no plaintext title) and owner-encrypted content", async () => {
    await savePage({ content: "# My Doc\n\ntext", existingId: "doc123" });
    const e = (nostrRuntime.publish as any).mock.calls[0][1];
    expect(e.kind).toBe(PAGES_KINDS.richDocument);
    expect(e.tags).toEqual([["d", "doc123"]]);
    expect(e.tags.find((t: string[]) => t[0] === "title")).toBeUndefined();
    expect(e.content).toBe("owner-enc");
    expect(e.pubkey).toBe(OWNER);
  });

  it("encrypts the versioned ProseMirror envelope, not Markdown", async () => {
    await savePage({ content: "# My Doc\n\nsome **bold**" });
    const plaintext = (nip44SelfEncrypt as any).mock.calls[0][1];
    const payload = JSON.parse(plaintext);
    expect(payload.format).toBe("prosemirror-json");
    expect(payload.version).toBe(1);
    expect(payload.doc.content[0]).toMatchObject({ type: "heading", attrs: { level: 1 } });
    expect(payload.doc.content[1].content[1]).toEqual({
      type: "text",
      text: "bold",
      marks: [{ type: "bold" }],
    });
  });

  it("derives the title from the first markdown line", async () => {
    const page = await savePage({ content: "# Roadmap\n\nstuff", existingId: "d1" });
    expect(page.title).toBe("Roadmap");
  });

  it("signs with the editKey (event pubkey = editKey pubkey) when one is supplied", async () => {
    const editKey = "11".repeat(32);
    await savePage({ content: "x", existingId: "d2", viewKey: "22".repeat(32), editKey });
    const e = (nostrRuntime.publish as any).mock.calls[0][1];
    expect(e.pubkey).toBe(pubkeyFromHex(editKey));
    // editKey present ⇒ content encrypted under the viewKey, not the owner key
    expect(e.content).toBe("vk-enc");
  });
});

describe("fetchMyPages", () => {
  const doc = (dTag: string, createdAt = 100): Event => ({
    id: `hex-${dTag}`,
    pubkey: OWNER,
    kind: PAGES_KINDS.document,
    created_at: createdAt,
    sig: "s",
    content: "ct",
    tags: [["d", dTag]],
  });

  it("self-decrypts each doc to recover its title and marks it encrypted", async () => {
    (nostrRuntime.querySync as any).mockImplementation((_r: unknown, f: any) =>
      Promise.resolve(f.kinds?.includes(5) ? [] : [doc("a1")]),
    );
    (nip44SelfDecrypt as any).mockResolvedValue("# Meeting notes\n\n- one");
    const pages = await fetchMyPages();
    expect(pages).toHaveLength(1);
    expect(pages[0].title).toBe("Meeting notes");
    expect(pages[0].isEncrypted).toBe(true);
  });

  it("drops a doc the author deleted via NIP-09 (survives refresh)", async () => {
    (nostrRuntime.querySync as any).mockImplementation((_r: unknown, f: any) =>
      Promise.resolve(
        f.kinds?.includes(5)
          ? [
              {
                id: "del",
                pubkey: OWNER,
                kind: 5,
                created_at: 200,
                sig: "s",
                content: "",
                tags: [["a", `${PAGES_KINDS.document}:${OWNER}:gone`]],
              },
            ]
          : [doc("gone"), doc("kept")],
      ),
    );
    const pages = await fetchMyPages();
    expect(pages.map((p) => p.id)).toEqual(["kept"]);
  });
});

describe("fetchPage", () => {
  it("decrypts a shared doc with the supplied viewKey", async () => {
    (nostrRuntime.querySync as any).mockImplementation((_r: unknown, f: any) =>
      Promise.resolve(
        f.kinds?.includes(PAGES_KINDS.document)
          ? [
              {
                id: "h",
                pubkey: OWNER,
                kind: PAGES_KINDS.document,
                created_at: 1,
                sig: "s",
                content: "ct",
                tags: [["d", "d9"]],
              },
            ]
          : [],
      ),
    );
    (nip44SelfDecrypt as any).mockResolvedValue("# Shared\n\nhi");
    const page = await fetchPage(OWNER, "d9", "33".repeat(32));
    expect(page?.title).toBe("Shared");
    expect(page?.content).toBe("# Shared\n\nhi");
  });
});

describe("deletePage", () => {
  it("publishes a NIP-09 kind-5 with the a-tag address", async () => {
    await deletePage(`${PAGES_KINDS.document}:${OWNER}:d1`);
    const e = (nostrRuntime.publish as any).mock.calls[0][1];
    expect(e.kind).toBe(5);
    expect(e.tags).toContainEqual(["a", `${PAGES_KINDS.document}:${OWNER}:d1`]);
  });
});

describe("sharePage", () => {
  it("mints a viewKey, re-publishes the doc and returns an nkeys link (view-only)", async () => {
    const res = await sharePage({
      address: `${PAGES_KINDS.document}:${OWNER}:d1`,
      content: "# T\n\nx",
      canEdit: false,
    });
    expect(res.viewKey).toMatch(/^[0-9a-f]{64}$/);
    expect(res.editKey).toBeUndefined();
    expect(res.url).toMatch(/^https:\/\/pages\.formstr\.app\/doc\/naddr1/);
    expect(res.url).toContain("#nkeys1");
    // The doc was re-published encrypted under the viewKey.
    const e = (nostrRuntime.publish as any).mock.calls[0][1];
    expect(e.content).toBe("vk-enc");
  });

  it("bumps created_at past the version it replaces (same-second share cannot tie)", async () => {
    const future = Math.floor(Date.now() / 1000) + 60;
    routeQuerySync({
      docs: [
        {
          id: "old",
          pubkey: OWNER,
          kind: PAGES_KINDS.document,
          created_at: future,
          sig: "s",
          content: "ct",
          tags: [["d", "d1"]],
        },
      ],
      metadata: () => [],
    });
    const res = await sharePage({
      address: `${PAGES_KINDS.document}:${OWNER}:d1`,
      content: "x",
      canEdit: false,
    });
    const docEvent = (nostrRuntime.publish as any).mock.calls
      .map((c: any[]) => c[1])
      .find((e: any) => e.kind === PAGES_KINDS.document);
    expect(docEvent.created_at).toBe(future + 1);
    expect(res.url).toMatch(/^https:\/\/pages\.formstr\.app\/doc\//);
  });

  it("mints an editKey too when canEdit, and signs as the editKey", async () => {
    const res = await sharePage({
      address: `${PAGES_KINDS.document}:${OWNER}:d1`,
      content: "x",
      canEdit: true,
    });
    expect(res.editKey).toMatch(/^[0-9a-f]{64}$/);
    const e = (nostrRuntime.publish as any).mock.calls[0][1];
    expect(e.pubkey).toBe(pubkeyFromHex(res.editKey!));
  });
});

/** A kind-34579 metadata event whose ciphertext `ct` the test maps to JSON. */
const metaEvent = (addr: string, ct: string, createdAt = 5): Event => ({
  id: `meta-${addr}-${createdAt}`,
  pubkey: OWNER,
  kind: PAGES_KINDS.docMetadata,
  created_at: createdAt,
  sig: "s",
  content: ct,
  tags: [["d", addr]],
});

/** Dispatch querySync by filter kind; metadata queries optionally by #d. */
const routeQuerySync = (routes: {
  metadata?: (dFilter?: string[]) => Event[];
  legacyList?: Event[];
  docs?: Event[];
  deletions?: Event[];
}) => {
  (nostrRuntime.querySync as any).mockImplementation((_r: unknown, f: any) => {
    if (f.kinds?.includes(PAGES_KINDS.docMetadata)) {
      return Promise.resolve(routes.metadata?.(f["#d"]) ?? []);
    }
    if (f.kinds?.includes(PAGES_KINDS.sharedPagesList)) {
      return Promise.resolve(routes.legacyList ?? []);
    }
    if (f.kinds?.includes(5)) return Promise.resolve(routes.deletions ?? []);
    return Promise.resolve(routes.docs ?? []);
  });
};

describe("doc metadata (kind 34579) — upstream read-merge-write", () => {
  const addr = `${PAGES_KINDS.document}:${OWNER}:d1`;

  it("setDocTags PRESERVES existing viewKey/editKey/sharedAs (no clobber)", async () => {
    routeQuerySync({
      metadata: () => [metaEvent(addr, "ct-meta")],
    });
    (nip44SelfDecrypt as any).mockResolvedValue(
      JSON.stringify({ tags: ["old"], viewKey: "vk", sharedAs: "33457:x:d9" }),
    );
    let written = "";
    (nip44SelfEncrypt as any).mockImplementation((_s: unknown, plain: string) => {
      written = plain;
      return Promise.resolve("enc");
    });
    await setDocTags(addr, ["work", "ideas"]);
    expect(JSON.parse(written)).toEqual({
      tags: ["work", "ideas"],
      viewKey: "vk",
      sharedAs: "33457:x:d9",
    });
    const e = (nostrRuntime.publish as any).mock.calls[0][1];
    expect(e.kind).toBe(PAGES_KINDS.docMetadata);
    expect(e.tags).toContainEqual(["d", addr]);
  });

  it("setDocTitle sets a custom title; blank clears it", async () => {
    routeQuerySync({ metadata: () => [metaEvent(addr, "ct-meta")] });
    (nip44SelfDecrypt as any).mockResolvedValue(JSON.stringify({ tags: ["a"], title: "Old" }));
    const written: string[] = [];
    (nip44SelfEncrypt as any).mockImplementation((_s: unknown, plain: string) => {
      written.push(plain);
      return Promise.resolve("enc");
    });
    await setDocTitle(addr, "Renamed");
    await setDocTitle(addr, "");
    expect(JSON.parse(written[0])).toEqual({ tags: ["a"], title: "Renamed" });
    expect(JSON.parse(written[1])).toEqual({ tags: ["a"] }); // title removed
  });

  it("always writes a tags array even when the patch omits it (upstream DocMetadata.tags is required)", async () => {
    // No existing metadata for this address → merged object would otherwise have
    // no `tags` key, which makes pages.formstr.app's DocMetadataContext throw on
    // `meta.tags.length` and lose ALL doc titles/tags/sharedAs.
    routeQuerySync({ metadata: () => [] });
    let written = "";
    (nip44SelfEncrypt as any).mockImplementation((_s: unknown, plain: string) => {
      written = plain;
      return Promise.resolve("enc");
    });
    await saveDocMetadata(addr, { viewKey: "vk" });
    const obj = JSON.parse(written);
    expect(Array.isArray(obj.tags)).toBe(true);
    expect(obj).toEqual({ tags: [], viewKey: "vk" });
  });

  it("saveDocMetadata strictly supersedes the version it merged from (same-second tie)", async () => {
    // Two saves in the same second tie on created_at and NIP-01 tie-breaking
    // (lowest id wins) can resurrect the stale copy — the republish must be
    // strictly newer than the event the merge was read from.
    const future = Math.floor(Date.now() / 1000) + 50;
    routeQuerySync({ metadata: () => [metaEvent(addr, "ct-meta", future)] });
    (nip44SelfDecrypt as any).mockResolvedValue(JSON.stringify({ tags: [] }));
    await saveDocMetadata(addr, { viewKey: "vk" });
    const e = (nostrRuntime.publish as any).mock.calls[0][1];
    expect(e.created_at).toBe(future + 1);
  });

  it("saveDocMetadata preserves UNKNOWN upstream keys on rewrite", async () => {
    routeQuerySync({ metadata: () => [metaEvent(addr, "ct-meta")] });
    (nip44SelfDecrypt as any).mockResolvedValue(JSON.stringify({ futureField: 42 }));
    let written = "";
    (nip44SelfEncrypt as any).mockImplementation((_s: unknown, plain: string) => {
      written = plain;
      return Promise.resolve("enc");
    });
    await saveDocMetadata(addr, { viewKey: "vk" });
    expect(JSON.parse(written)).toEqual({ futureField: 42, viewKey: "vk", tags: [] });
  });

  it("fetchDocTags returns a map of address -> tags", async () => {
    routeQuerySync({ metadata: () => [metaEvent(addr, "ct-meta")] });
    (nip44SelfDecrypt as any).mockResolvedValue(JSON.stringify({ tags: ["work"] }));
    const map = await fetchDocTags([addr]);
    expect(map.get(addr)).toEqual(["work"]);
  });

  it("fetchAllDocMetadata keeps only the newest event per address", async () => {
    routeQuerySync({
      metadata: () => [metaEvent(addr, "ct-old", 1), metaEvent(addr, "ct-new", 9)],
    });
    (nip44SelfDecrypt as any).mockImplementation((_s: unknown, ct: string) =>
      Promise.resolve(
        ct === "ct-new" ? JSON.stringify({ tags: ["new"] }) : JSON.stringify({ tags: ["old"] }),
      ),
    );
    const all = await fetchAllDocMetadata();
    expect(all.get(addr)).toEqual({ tags: ["new"] });
  });
});

describe("shared docs — kind-34579 viewKey entries (upstream model)", () => {
  const shared = `${PAGES_KINDS.document}:bbbb:dx`;

  it("fetchSharedList returns metadata entries that carry a viewKey", async () => {
    routeQuerySync({
      metadata: () => [metaEvent(shared, "ct-shared"), metaEvent("33457:cccc:dt", "ct-tagsonly")],
    });
    (nip44SelfDecrypt as any).mockImplementation((_s: unknown, ct: string) =>
      Promise.resolve(
        ct === "ct-shared"
          ? JSON.stringify({ tags: [], viewKey: "vk1", editKey: "ek1" })
          : JSON.stringify({ tags: ["work"] }),
      ),
    );
    const entries = await fetchSharedList();
    expect(entries).toEqual([[shared, "vk1", "ek1"]]);
  });

  it("migrates legacy kind-11234 entries into doc metadata", async () => {
    routeQuerySync({
      metadata: () => [],
      legacyList: [
        {
          id: "x",
          pubkey: OWNER,
          kind: PAGES_KINDS.sharedPagesList,
          created_at: 5,
          sig: "s",
          content: "ct-legacy",
          tags: [],
        },
      ],
    });
    (nip44SelfDecrypt as any).mockImplementation((_s: unknown, ct: string) =>
      ct === "ct-legacy"
        ? Promise.resolve(JSON.stringify([[shared, "vk1"]]))
        : Promise.reject(new Error("nope")),
    );
    const entries = await fetchSharedList();
    expect(entries).toEqual([[shared, "vk1"]]);
    // The legacy entry was republished as kind-34579 metadata for that address.
    const metaPublish = (nostrRuntime.publish as any).mock.calls
      .map((c: any[]) => c[1])
      .find((e: any) => e.kind === PAGES_KINDS.docMetadata);
    expect(metaPublish).toBeDefined();
    expect(metaPublish.tags).toContainEqual(["d", shared]);
  });

  it("addSharedPage writes the keys into the doc's metadata", async () => {
    routeQuerySync({ metadata: () => [] });
    let written = "";
    (nip44SelfEncrypt as any).mockImplementation((_s: unknown, plain: string) => {
      written = plain;
      return Promise.resolve("enc");
    });
    await addSharedPage([shared, "vk1", "ek1"]);
    expect(JSON.parse(written)).toEqual({ viewKey: "vk1", editKey: "ek1", tags: [] });
    const e = (nostrRuntime.publish as any).mock.calls[0][1];
    expect(e.kind).toBe(PAGES_KINDS.docMetadata);
    expect(e.tags).toContainEqual(["d", shared]);
  });
});

describe("sharePage — upstream bookkeeping", () => {
  const original = `${PAGES_KINDS.document}:${OWNER}:d1`;

  it("records the share keys in the new address's doc metadata", async () => {
    const written: string[] = [];
    (nip44SelfEncrypt as any).mockImplementation((signer: unknown, plain: string) => {
      if (signer === mockSigner) written.push(plain);
      return Promise.resolve(signer === mockSigner ? "owner-enc" : "vk-enc");
    });
    const res = await sharePage({ address: original, content: "# T\n\nx", canEdit: false });
    const metaWrite = written.map((w) => JSON.parse(w)).find((o) => o.viewKey);
    expect(metaWrite).toEqual({ viewKey: res.viewKey, tags: [] });
  });

  it("edit-share marks the ORIGINAL doc with sharedAs (owner's doc)", async () => {
    const written: string[] = [];
    (nip44SelfEncrypt as any).mockImplementation((signer: unknown, plain: string) => {
      if (signer === mockSigner) written.push(plain);
      return Promise.resolve("enc");
    });
    const res = await sharePage({ address: original, content: "x", canEdit: true });
    const sharedAddress = `${PAGES_KINDS.document}:${pubkeyFromHex(res.editKey!)}:d1`;
    const parsed = written.map((w) => JSON.parse(w));
    expect(parsed).toContainEqual({ viewKey: res.viewKey, editKey: res.editKey, tags: [] });
    expect(parsed).toContainEqual({ sharedAs: sharedAddress, tags: [] });
    expect(res.address).toBe(sharedAddress);
  });

  it("edit RE-share returns the existing link WITHOUT republishing (no edit-stomp)", async () => {
    const sharedAddr = `${PAGES_KINDS.document}:eeee:d1`;
    routeQuerySync({
      metadata: (dFilter) => {
        if (dFilter?.includes(original)) return [metaEvent(original, "ct-orig")];
        if (dFilter?.includes(sharedAddr)) return [metaEvent(sharedAddr, "ct-shared")];
        return [];
      },
    });
    (nip44SelfDecrypt as any).mockImplementation((_s: unknown, ct: string) =>
      Promise.resolve(
        ct === "ct-orig"
          ? JSON.stringify({ sharedAs: sharedAddr })
          : JSON.stringify({ viewKey: "vk1", editKey: "ek1" }),
      ),
    );
    const res = await sharePage({ address: original, content: "stale local copy", canEdit: true });
    expect(nostrRuntime.publish).not.toHaveBeenCalled();
    expect(res.address).toBe(sharedAddr);
    expect(res.viewKey).toBe("vk1");
    expect(res.editKey).toBe("ek1");
  });
});

describe("fetchMyPages — metadata integration", () => {
  it("uses the metadata title/viewKey/sharedAs for renamed + shared docs", async () => {
    const addr = `${PAGES_KINDS.document}:${OWNER}:a1`;
    routeQuerySync({
      docs: [
        {
          id: "hex-a1",
          pubkey: OWNER,
          kind: PAGES_KINDS.document,
          created_at: 100,
          sig: "s",
          content: "ct-doc",
          tags: [["d", "a1"]],
        },
      ],
      metadata: () => [metaEvent(addr, "ct-meta")],
    });
    (nip44SelfDecrypt as any).mockImplementation((_s: unknown, ct: string) =>
      ct === "ct-meta"
        ? Promise.resolve(
            JSON.stringify({ title: "Renamed", viewKey: "vk1", sharedAs: "33457:e:a1" }),
          )
        : Promise.reject(new Error("owner cannot decrypt a viewKey-encrypted doc")),
    );
    const pages = await fetchMyPages();
    expect(pages[0].title).toBe("Renamed");
    expect(pages[0].viewKey).toBe("vk1");
    expect(pages[0].sharedAs).toBe("33457:e:a1");
  });
});

describe("deletePage — version e-tags", () => {
  it("e-tags every version of the doc in the kind-5 (upstream deleteEvent)", async () => {
    const addr = `${PAGES_KINDS.document}:${OWNER}:d1`;
    routeQuerySync({
      docs: [
        {
          id: "v1",
          pubkey: OWNER,
          kind: 33457,
          created_at: 1,
          sig: "s",
          content: "",
          tags: [["d", "d1"]],
        },
        {
          id: "v2",
          pubkey: OWNER,
          kind: 33457,
          created_at: 2,
          sig: "s",
          content: "",
          tags: [["d", "d1"]],
        },
      ],
    });
    await deletePage(addr);
    const e = (nostrRuntime.publish as any).mock.calls[0][1];
    expect(e.tags).toContainEqual(["a", addr]);
    expect(e.tags).toContainEqual(["e", "v1"]);
    expect(e.tags).toContainEqual(["e", "v2"]);
  });
});

describe("fetchPage — metadata viewKey fallback", () => {
  it("decrypts with the doc-metadata viewKey when self-decrypt fails", async () => {
    routeQuerySync({
      metadata: () => [metaEvent(`${PAGES_KINDS.document}:ffff:d9`, "ct-meta")],
      docs: [
        {
          id: "h",
          pubkey: "ffff",
          kind: PAGES_KINDS.document,
          created_at: 1,
          sig: "s",
          content: "ct-doc",
          tags: [["d", "d9"]],
        },
      ],
    });
    (nip44SelfDecrypt as any).mockImplementation((signer: unknown, ct: string) => {
      if (ct === "ct-meta") return Promise.resolve(JSON.stringify({ viewKey: "11".repeat(32) }));
      if (signer === mockSigner) return Promise.reject(new Error("not ours"));
      return Promise.resolve("# Via metadata\n\nx"); // LocalSigner(viewKey) path
    });
    const page = await fetchPage("ffff", "d9");
    expect(page?.title).toBe("Via metadata");
    expect(page?.isEncrypted).toBe(false);
    expect(page?.viewKey).toBe("11".repeat(32));
  });
});

describe("v2 group sharing", () => {
  const VK = "44".repeat(32);
  const original = `${PAGES_KINDS.document}:${OWNER}:d1`;

  it("enableGroupSharing re-publishes under the viewKey and writes the roster", async () => {
    routeQuerySync({ metadata: () => [] });
    const res = await enableGroupSharing({
      address: original,
      content: "# T\n\nx",
      mode: "open",
      viewKey: VK,
    });
    expect(res.address).toBe(original); // address is unchanged (root), unlike legacy edit-key shares
    expect(res.viewKey).toBe(VK);
    expect(res.mode).toBe("open");

    const events = (nostrRuntime.publish as any).mock.calls.map((c: any[]) => c[1]);
    const content = events.find((e: any) => e.kind === PAGES_KINDS.document);
    // v2 content: d-tag + room a-tag, viewKey-encrypted, signed by the owner.
    expect(content.tags).toEqual([["d", "d1"], ["a", collabRoom(VK)]]);
    expect(content.content).toBe("vk-enc");
    expect(content.pubkey).toBe(OWNER);

    const roster = events.find((e: any) => e.kind === PAGES_KINDS.docMetadata);
    expect(roster.tags).toEqual([["d", original]]);
  });

  it("fetchRoster decodes a viewKey-encrypted roster", async () => {
    routeQuerySync({ metadata: () => [metaEvent(rosterDTag(OWNER, "d1"), "ct-roster")] });
    (nip44SelfDecrypt as any).mockResolvedValue(
      JSON.stringify({ mode: "open", members: [{ pubkey: "ed", role: "editor" }] }),
    );
    const roster = await fetchRoster(OWNER, "d1", VK);
    expect(roster).toEqual({
      v: 2,
      mode: "open",
      title: undefined,
      tags: [],
      members: [{ pubkey: "ed", role: "editor" }],
    });
  });

  it("fetchPage resolves the newest decryptable version across authors (open mode)", async () => {
    const ownerEvent = {
      id: "o",
      pubkey: OWNER,
      kind: PAGES_KINDS.document,
      created_at: 10,
      sig: "s",
      content: "ct-owner",
      tags: [["d", "d1"], ["a", collabRoom(VK)]],
    };
    const editorEvent = {
      id: "e",
      pubkey: "ed",
      kind: PAGES_KINDS.document,
      created_at: 20,
      sig: "s",
      content: "ct-ed",
      tags: [["d", "d1"], ["a", collabRoom(VK)]],
    };
    // The content query for an open roster is by #a (room), and routeQuerySync's
    // fallback returns `docs` for non-metadata kinds.
    routeQuerySync({
      metadata: () => [metaEvent(rosterDTag(OWNER, "d1"), "ct-roster")],
      docs: [ownerEvent, editorEvent],
    });
    (nip44SelfDecrypt as any).mockImplementation((_s: unknown, ct: string) => {
      if (ct === "ct-roster") return Promise.resolve(JSON.stringify({ mode: "open", members: [] }));
      if (ct === "ct-ed") return Promise.resolve("# Editor\n\nnewer");
      return Promise.resolve("# Owner\n\nolder");
    });

    const page = await fetchPage(OWNER, "d1", VK);
    expect(page?.address).toBe(original);
    expect(page?.pubkey).toBe("ed");
    expect(page?.content).toBe("# Editor\n\nnewer");
    expect(page?.title).toBe("Editor");
  });
});

describe("rich documents (kind 33458)", () => {
  const richEnvelope = (doc: unknown) => JSON.stringify({ format: "prosemirror-json", version: 1, doc });
  const header = {
    type: "pageHeader",
    attrs: { section: 0, variant: "default" },
    content: [{ type: "paragraph", content: [{ type: "text", text: "ACME" }] }],
  };
  const body = {
    type: "doc",
    content: [
      header,
      { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Plan" }] },
      { type: "paragraph", content: [{ type: "text", text: "old body" }] },
    ],
  };
  const docEvent = (kind: number, d: string, content: string, createdAt = 100, pubkey = OWNER): Event => ({
    id: `${kind}-${d}-${createdAt}`,
    pubkey,
    kind,
    created_at: createdAt,
    sig: "s",
    content,
    tags: [["d", d]],
  });
  /** Decrypt by ciphertext: rich docs, legacy docs and metadata in one table. */
  const decryptTable = (table: Record<string, string>) =>
    (nip44SelfDecrypt as any).mockImplementation((_s: unknown, ct: string) =>
      ct in table ? Promise.resolve(table[ct]) : Promise.reject(new Error("not ours")),
    );
  const published = () => (nostrRuntime.publish as any).mock.calls.map((c: any[]) => c[1]);
  const encryptedPlaintexts = () => (nip44SelfEncrypt as any).mock.calls.map((c: any[]) => c[1] as string);

  it("fetchPage returns the ProseMirror body and its Markdown projection", async () => {
    routeQuerySync({ docs: [docEvent(PAGES_KINDS.richDocument, "r1", "ct-rich")] });
    decryptTable({ "ct-rich": richEnvelope(body) });
    const page = await fetchPage(OWNER, "r1");
    expect(page).toMatchObject({
      kind: PAGES_KINDS.richDocument,
      address: `${PAGES_KINDS.richDocument}:${OWNER}:r1`,
      title: "Plan",
      content: "# Plan\n\nold body",
      doc: body,
      isEncrypted: false,
    });
  });

  it("fetchPage prefers an upgraded rich copy over the legacy page at the same d-tag", async () => {
    routeQuerySync({
      docs: [docEvent(PAGES_KINDS.document, "u1", "ct-legacy", 500), docEvent(PAGES_KINDS.richDocument, "u1", "ct-rich", 100)],
    });
    decryptTable({ "ct-legacy": "# Old", "ct-rich": richEnvelope(body) });
    const page = await fetchPage(OWNER, "u1");
    expect(page?.kind).toBe(PAGES_KINDS.richDocument);
    expect(page?.title).toBe("Plan");
  });

  it("fetchMyPages lists both kinds and hides a legacy page once its rich copy exists", async () => {
    routeQuerySync({
      docs: [
        docEvent(PAGES_KINDS.document, "u1", "ct-legacy"),
        docEvent(PAGES_KINDS.richDocument, "u1", "ct-rich"),
        docEvent(PAGES_KINDS.document, "old", "ct-old"),
      ],
    });
    decryptTable({ "ct-legacy": "# Stale", "ct-rich": richEnvelope(body), "ct-old": "# Still legacy" });
    const list = await fetchMyPages();
    expect(list.map((p) => [p.address, p.title]).sort()).toEqual([
      [`${PAGES_KINDS.document}:${OWNER}:old`, "Still legacy"],
      [`${PAGES_KINDS.richDocument}:${OWNER}:u1`, "Plan"],
    ]);
  });

  it("updating a rich doc keeps its kind, bumps created_at and keeps its header band", async () => {
    const future = Math.floor(Date.now() / 1000) + 60;
    routeQuerySync({ docs: [docEvent(PAGES_KINDS.richDocument, "r1", "ct-rich", future)] });
    decryptTable({ "ct-rich": richEnvelope(body) });
    const page = await savePage({ existingId: "r1", content: "# Plan\n\nnew **body**" });

    const [event] = published();
    expect(event.kind).toBe(PAGES_KINDS.richDocument);
    expect(event.created_at).toBe(future + 1);
    const saved = JSON.parse(encryptedPlaintexts()[0]);
    expect(saved.doc.content[0]).toEqual(header);
    expect(saved.doc.content[2].content[1]).toEqual({ type: "text", text: "body", marks: [{ type: "bold" }] });
    expect(page.content).toBe("# Plan\n\nnew **body**");
  });

  it("upgrades a personal legacy page on save: rich event, metadata moved, legacy deleted", async () => {
    const legacy = `${PAGES_KINDS.document}:${OWNER}:l1`;
    const rich = `${PAGES_KINDS.richDocument}:${OWNER}:l1`;
    routeQuerySync({
      docs: [docEvent(PAGES_KINDS.document, "l1", "ct-legacy")],
      metadata: (d) => (d?.includes(legacy) ? [metaEvent(legacy, "ct-meta")] : []),
    });
    decryptTable({ "ct-legacy": "# Notes", "ct-meta": JSON.stringify({ tags: ["work"], title: "Renamed" }) });

    const page = await savePage({ existingId: "l1", content: "# Notes\n\nupgraded" });

    expect(page.address).toBe(rich);
    const events = published();
    expect(events[0].kind).toBe(PAGES_KINDS.richDocument);
    const metaWrite = events.find((e: Event) => e.kind === PAGES_KINDS.docMetadata);
    expect(metaWrite.tags).toEqual([["d", rich]]);
    expect(encryptedPlaintexts()).toContain(JSON.stringify({ tags: ["work"], title: "Renamed" }));
    const deletion = events.find((e: Event) => e.kind === 5);
    expect(deletion.tags).toContainEqual(["a", legacy]);
    expect(deletion.tags).toContainEqual(["k", String(PAGES_KINDS.document)]);
  });

  it("keeps a shared legacy page on the legacy kind so links keep working", async () => {
    const legacy = `${PAGES_KINDS.document}:${OWNER}:s1`;
    routeQuerySync({
      docs: [docEvent(PAGES_KINDS.document, "s1", "ct-legacy")],
      metadata: (d) => (d?.includes(legacy) ? [metaEvent(legacy, "ct-meta")] : []),
    });
    decryptTable({ "ct-legacy": "# Shared", "ct-meta": JSON.stringify({ viewKey: "55".repeat(32), tags: [] }) });

    await savePage({ existingId: "s1", content: "# Shared\n\nedit" });

    const events = published();
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe(PAGES_KINDS.document);
    expect(encryptedPlaintexts()[0]).toBe("# Shared\n\nedit");
  });

  it("a first-time editor of a shared legacy doc writes the doc's kind, not a new rich event", async () => {
    const VK = "66".repeat(32);
    routeQuerySync({ docs: [docEvent(PAGES_KINDS.document, "g1", "ct-group", 100, "ffff")] });
    (nip44SelfDecrypt as any).mockResolvedValue("# Group doc");
    await savePage({ existingId: "g1", content: "# Group doc\n\nmine", viewKey: VK });
    const [event] = published();
    expect(event.kind).toBe(PAGES_KINDS.document);
    expect(event.tags).toEqual([["d", "g1"], ["a", collabRoom(VK)]]);
  });

  it("deletePage tags the kind-5 with the document's own kind", async () => {
    await deletePage(`${PAGES_KINDS.richDocument}:${OWNER}:r1`);
    const deletion = published()[0];
    expect(deletion.tags).toContainEqual(["k", String(PAGES_KINDS.richDocument)]);
  });
});
