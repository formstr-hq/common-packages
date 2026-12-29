import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/services", () => ({
  driveFiles: {
    DriveError: class DriveError extends Error {
      constructor(
        message: string,
        readonly code: string,
      ) {
        super(message);
      }
    },
    folderOf: (f: { folderPath?: string }) => f.folderPath ?? "/",
    listDriveFiles: vi.fn(),
    uploadDriveFile: vi.fn(),
    downloadDriveFile: vi.fn(),
    removeDriveFile: vi.fn(() => Promise.resolve()),
    renameDriveFile: vi.fn(() => Promise.resolve()),
    moveDriveFile: vi.fn(() => Promise.resolve()),
  },
}));

import { driveFiles } from "../src/services";
import { driveTools } from "../src/tools/drive";
import type { ToolCtx } from "../src/tools/types";

type FakeTools = Map<string, { handler: (a: any) => Promise<any> }>;

function fakeServer(): { server: { tools: FakeTools }; tools: FakeTools } {
  const tools: FakeTools = new Map();
  return { server: { tools }, tools };
}

// Replicates the stdio adapter's gating: skip `write` tools unless allowWrites,
// and inject the ctx so the existing single-arg handler call sites still work.
function registerDrive(server: { tools: FakeTools }, ctx: ToolCtx) {
  for (const t of driveTools) {
    if (t.write && !ctx.allowWrites) continue;
    server.tools.set(t.name, { handler: (a: any) => t.handler(a, ctx) });
  }
}

const FILE = {
  name: "a.txt",
  size: 10,
  type: "text/plain",
  folderPath: "/work",
  blobHash: "h",
  servers: ["s"],
  encryptionKey: "SECRET",
  uploadedAt: 0,
};

describe("drive tools", () => {
  beforeEach(() => vi.clearAllMocks());

  it("browse_files never exposes secrets", async () => {
    (driveFiles.listDriveFiles as any).mockResolvedValue([FILE]);
    const { server, tools } = fakeServer();
    registerDrive(server, { allowWrites: false });
    const res = await tools.get("browse_files")!.handler({});
    const json = JSON.stringify(res);
    expect(json).not.toMatch(/SECRET/);
    expect(json).not.toMatch(/encryptionKey/);
    expect(res.data.files).toEqual([
      { name: "a.txt", size: 10, type: "text/plain", folder: "/work" },
    ]);
  });

  it("get_file_info returns safe metadata and never exposes the key/hash/server", async () => {
    (driveFiles.listDriveFiles as any).mockResolvedValue([FILE]);
    const { server, tools } = fakeServer();
    registerDrive(server, { allowWrites: false });
    const res = await tools.get("get_file_info")!.handler({ name: "a.txt" });
    const json = JSON.stringify(res);
    expect(json).not.toMatch(/SECRET/);
    expect(json).not.toMatch(/encryptionKey/);
    expect(res.data.file).toEqual({
      name: "a.txt",
      size: 10,
      type: "text/plain",
      folder: "/work",
      uploadedAt: 0,
    });
  });

  it("does not register write tools when allowWrites is false", () => {
    const { server, tools } = fakeServer();
    registerDrive(server, { allowWrites: false });
    expect(tools.has("delete_file")).toBe(false);
    expect(tools.has("rename_file")).toBe(false);
    expect(tools.has("move_file")).toBe(false);
  });

  it("delete_file is gated: blocked without confirm, deletes with confirm", async () => {
    (driveFiles.listDriveFiles as any).mockResolvedValue([FILE]);
    const { server, tools } = fakeServer();
    registerDrive(server, { allowWrites: true });

    const blocked = await tools.get("delete_file")!.handler({ name: "a.txt" });
    expect(blocked.ok).toBe(false);
    expect(driveFiles.removeDriveFile).not.toHaveBeenCalled();

    await tools.get("delete_file")!.handler({ name: "a.txt", confirm: true });
    expect(driveFiles.removeDriveFile).toHaveBeenCalledWith(expect.objectContaining({ blobHash: "h" }));
  });

  it("rename_file renames the resolved file when confirmed", async () => {
    (driveFiles.listDriveFiles as any).mockResolvedValue([FILE]);
    const { server, tools } = fakeServer();
    registerDrive(server, { allowWrites: true });
    await tools.get("rename_file")!.handler({ name: "a.txt", newName: "b.txt", confirm: true });
    expect(driveFiles.renameDriveFile).toHaveBeenCalledWith(expect.objectContaining({ blobHash: "h" }), "b.txt");
  });

  it("move_file moves the resolved file when confirmed", async () => {
    (driveFiles.listDriveFiles as any).mockResolvedValue([FILE]);
    const { server, tools } = fakeServer();
    registerDrive(server, { allowWrites: true });
    await tools.get("move_file")!.handler({ name: "a.txt", newFolder: "/done", confirm: true });
    expect(driveFiles.moveDriveFile).toHaveBeenCalledWith(expect.objectContaining({ blobHash: "h" }), "/done");
  });

  it("fails clearly when the named file is not found", async () => {
    (driveFiles.listDriveFiles as any).mockResolvedValue([]);
    const { server, tools } = fakeServer();
    registerDrive(server, { allowWrites: true });
    const res = await tools.get("delete_file")!.handler({ name: "missing.txt", confirm: true });
    expect(res.ok).toBe(false);
    expect(driveFiles.removeDriveFile).not.toHaveBeenCalled();
  });

  it("fails when a name is ambiguous across folders (asks to disambiguate)", async () => {
    (driveFiles.listDriveFiles as any).mockResolvedValue([
      FILE,
      { ...FILE, folderPath: "/other", blobHash: "h3" },
    ]);
    const { server, tools } = fakeServer();
    registerDrive(server, { allowWrites: true });
    const res = await tools.get("delete_file")!.handler({ name: "a.txt", confirm: true });
    expect(res.ok).toBe(false);
    expect(driveFiles.removeDriveFile).not.toHaveBeenCalled();
  });

  it("browse_files filters by folder without matching sibling names", async () => {
    (driveFiles.listDriveFiles as any).mockResolvedValue([
      FILE,
      { ...FILE, name: "sub.txt", folderPath: "/work/2026" },
      { ...FILE, name: "no.txt", folderPath: "/workshop" },
      { ...FILE, name: "root.txt", folderPath: undefined },
    ]);
    const { server, tools } = fakeServer();
    registerDrive(server, { allowWrites: false });
    const names = async (args: object) =>
      (await tools.get("browse_files")!.handler(args)).data.files.map((f: { name: string }) => f.name);
    expect(await names({ folder: "work/" })).toEqual(["a.txt", "sub.txt"]);
    expect(await names({ folder: "/" })).toHaveLength(4);
  });

  describe("files in and out", () => {
    const files = { read: vi.fn(), create: vi.fn() };
    const setup = (ctx: Partial<ToolCtx> = { files }) => {
      const { server, tools } = fakeServer();
      registerDrive(server, { allowWrites: false, ...ctx });
      return tools;
    };

    it("upload_file works without --allow-writes, guesses the type and reports where it landed", async () => {
      files.read.mockResolvedValue({ bytes: new Uint8Array([1]), name: "cv.PDF" });
      (driveFiles.uploadDriveFile as any).mockResolvedValue({
        name: "cv.PDF", folder: "/", size: 1, servers: ["https://s.example"], alreadyThere: false, relaysAccepted: 3, relaysTotal: 4,
      });
      const res = await setup().get("upload_file")!.handler({ path: "/tmp/cv.PDF" });
      expect(driveFiles.uploadDriveFile).toHaveBeenCalledWith({ bytes: new Uint8Array([1]), name: "cv.PDF", type: "application/pdf" });
      expect(res.ok).toBe(true);
      expect(res.text).toMatch(/https:\/\/s\.example.*3\/4 relays/);
    });

    it("passes on error messages and Drive's own error codes", async () => {
      files.read.mockResolvedValue({ bytes: new Uint8Array([1]), name: "a" });
      (driveFiles.uploadDriveFile as any).mockRejectedValueOnce(
        new Error("Unable to upload to any Blossom server: https://s (unpaid)"),
      );
      const upload = setup().get("upload_file")!;
      expect((await upload.handler({ path: "/a" })).text).toContain("https://s (unpaid)");
      (driveFiles.uploadDriveFile as any).mockRejectedValueOnce(new driveFiles.DriveError("set it up", "NO_DRIVE"));
      expect(await upload.handler({ path: "/a" })).toMatchObject({ ok: false, errorCode: "NO_DRIVE" });
    });

    it("download_file saves the decrypted bytes through the host", async () => {
      (driveFiles.listDriveFiles as any).mockResolvedValue([FILE]);
      (driveFiles.downloadDriveFile as any).mockResolvedValue(new Uint8Array([1, 2]));
      files.create.mockResolvedValue("/tmp/out.txt");
      const res = await setup().get("download_file")!.handler({ name: "a.txt", saveTo: "/tmp/out.txt" });
      expect(files.create).toHaveBeenCalledWith("/tmp/out.txt", new Uint8Array([1, 2]));
      expect(res.data).toEqual({ path: "/tmp/out.txt", size: 2 });
    });

    it("says so when the host has no filesystem", async () => {
      const tools = setup({});
      for (const [tool, args] of [["upload_file", { path: "/a" }], ["download_file", { name: "a", saveTo: "/b" }]] as const) {
        expect(await tools.get(tool)!.handler(args)).toMatchObject({ ok: false, errorCode: "NO_FILESYSTEM" });
      }
    });
  });
});
