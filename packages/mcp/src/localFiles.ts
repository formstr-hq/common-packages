import type { LocalFiles } from "@formstr/agent";
import { constants } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

/** Files are encrypted in memory, so keep them to a size that is safe to hold a few copies of. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

function resolvePath(path: string): string {
  const expanded = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
  // The server's working directory is whatever the MCP host picked, so a relative path would be a guess.
  if (!isAbsolute(expanded)) throw new Error(`Use an absolute path; got "${path}".`);
  return expanded;
}

function readable(err: unknown, path: string): Error {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return new Error(`No such file or folder: ${path}`);
  if (code === "EACCES" || code === "EPERM") return new Error(`Permission denied: ${path}`);
  if (code === "EEXIST") return new Error(`${path} already exists; choose another path.`);
  return err instanceof Error ? err : new Error(String(err));
}

/** The MCP server's own filesystem, for tools that move files in and out of Drive. */
export const localFiles: LocalFiles = {
  async read(path) {
    const full = resolvePath(path);
    try {
      // O_NONBLOCK: opening a FIFO must fail the isFile check below, not hang the server.
      const file = await open(full, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile()) throw new Error(`Not a regular file: ${full}`);
        if (info.size > MAX_FILE_BYTES) {
          throw new Error(`${full} is ${info.size} bytes; the limit is ${MAX_FILE_BYTES}. Use https://drive.formstr.app.`);
        }
        return { bytes: new Uint8Array(await file.readFile()), name: basename(full) };
      } finally {
        await file.close();
      }
    } catch (err) {
      throw readable(err, full);
    }
  },

  async create(path, bytes) {
    const full = resolvePath(path);
    try {
      await writeFile(full, bytes, { flag: "wx", mode: 0o600 });
      return full;
    } catch (err) {
      throw readable(err, full);
    }
  },
};
