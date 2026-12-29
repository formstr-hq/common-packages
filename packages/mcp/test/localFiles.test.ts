import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { localFiles, MAX_FILE_BYTES } from "../src/localFiles";

const dir = mkdtempSync(join(tmpdir(), "fmcp-files-"));
const at = (name: string) => join(dir, name);

describe("localFiles", () => {
  it("reads a file with its name", async () => {
    writeFileSync(at("a.txt"), "hi");
    expect(await localFiles.read(at("a.txt"))).toEqual({ bytes: new Uint8Array([104, 105]), name: "a.txt" });
  });

  it("refuses relative paths, folders, missing and oversized files", async () => {
    await expect(localFiles.read("a.txt")).rejects.toThrow("absolute path");
    await expect(localFiles.create("a.txt", new Uint8Array())).rejects.toThrow("absolute path");
    await expect(localFiles.read(dir)).rejects.toThrow("Not a regular file");
    await expect(localFiles.read(at("nope"))).rejects.toThrow("No such file");
    writeFileSync(at("big"), "");
    truncateSync(at("big"), MAX_FILE_BYTES + 1);
    await expect(localFiles.read(at("big"))).rejects.toThrow("the limit is");
  });

  it.skipIf(process.platform === "win32")("does not hang on a named pipe", async () => {
    execFileSync("mkfifo", [at("pipe")]);
    await expect(localFiles.read(at("pipe"))).rejects.toThrow("Not a regular file");
  });

  it("creates a private new file and never overwrites", async () => {
    expect(await localFiles.create(at("new.bin"), new Uint8Array([1, 2]))).toBe(at("new.bin"));
    expect(statSync(at("new.bin")).mode & 0o777).toBe(0o600);
    await expect(localFiles.create(at("new.bin"), new Uint8Array([3]))).rejects.toThrow("already exists");
    expect([...readFileSync(at("new.bin"))]).toEqual([1, 2]);
    await expect(localFiles.create(at("no/such/dir"), new Uint8Array())).rejects.toThrow("No such file or folder");
  });
});
