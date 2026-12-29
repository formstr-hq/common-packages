import { z } from "zod";

import { ok, fail, type ToolResult } from "../result";
import { requireConfirm } from "../safety";
import { driveFiles } from "../services";

import type { ToolCtx, ToolDef } from "./types";

type DriveFile = Awaited<ReturnType<typeof driveFiles.listDriveFiles>>[number];

/** What the model may see. SECURITY: never the encryption key, blob hash or raw metadata. */
function publicView(f: DriveFile) {
  return { name: f.name, size: f.size, type: f.type, folder: driveFiles.folderOf(f) };
}

/** Compares folders the way the drive stores them, so "work/" finds "/work". */
function samePath(a: string, b: string): boolean {
  const clean = (path: string) => path.split("/").map((part) => part.trim()).filter(Boolean).join("/");
  return clean(a) === clean(b);
}

/**
 * Resolve a single live file by name (+ optional folder). Returns a `fail` result
 * when the file is missing or the name is ambiguous, otherwise the file.
 */
async function resolveFile(
  name: string,
  folder: string | undefined,
): Promise<{ file: DriveFile } | { error: ToolResult }> {
  const matches = (await driveFiles.listDriveFiles()).filter(
    (f) => f.name === name && (folder === undefined || samePath(driveFiles.folderOf(f), folder)),
  );
  if (matches.length === 0) {
    return { error: fail(`No file named "${name}"${folder ? ` in ${folder}` : ""}.`, "NOT_FOUND") };
  }
  if (matches.length > 1) {
    const folders = matches.map((f) => driveFiles.folderOf(f)).join(", ");
    return {
      error: fail(
        `Multiple files named "${name}" exist (in: ${folders}). Specify "folder" to disambiguate.`,
        "AMBIGUOUS",
      ),
    };
  }
  return { file: matches[0] };
}

const MIME_TYPES: Record<string, string> = {
  pdf: "application/pdf", txt: "text/plain", md: "text/markdown", csv: "text/csv", html: "text/html",
  json: "application/json", xml: "application/xml", zip: "application/zip", gz: "application/gzip",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function guessType(name: string): string {
  const ext = /\.([^.]+)$/.exec(name)?.[1].toLowerCase() ?? "";
  return Object.hasOwn(MIME_TYPES, ext) ? MIME_TYPES[ext] : "application/octet-stream";
}

/** Runs a handler, turning failures into results the model can explain. */
function reporting<A>(action: string, run: (args: A, ctx: ToolCtx) => Promise<ToolResult>) {
  return async (args: A, ctx: ToolCtx): Promise<ToolResult> => {
    try {
      return await run(args, ctx);
    } catch (err) {
      const code = err instanceof driveFiles.DriveError ? err.code : "DRIVE_ERROR";
      return fail(`Could not ${action}: ${err instanceof Error ? err.message : String(err)}`, code);
    }
  };
}

const NO_FILESYSTEM = "This host gives the tools no access to local files. Use https://drive.formstr.app instead.";

export const driveTools: ToolDef[] = buildDriveTools();

function buildDriveTools(): ToolDef[] {
  const tools: ToolDef[] = [];
  let write = false;
  const server = {
    registerTool(
      name: string,
      config: Pick<ToolDef, "description" | "inputSchema">,
      handler: ToolDef["handler"],
    ) {
      tools.push({ name, ...config, handler, ...(write ? { write: true } : {}) });
    },
  };

  // ── Read ──────────────────────────────────────────────
  server.registerTool(
    "browse_files",
    {
      description: "List files in the user's encrypted drive, optionally under a folder.",
      inputSchema: { folder: z.string().optional() },
    },
    reporting("list files", async ({ folder }: { folder?: string }) => {
      const files = (await driveFiles.listDriveFiles()).map(publicView);
      const folders = [...new Set(files.map((f) => f.folder))].sort();
      const inside = (path: string) => samePath(path, folder!) || `${path}/`.startsWith(`/${folder!.replace(/^\/+|\/+$/g, "")}/`);
      const shown = folder && !samePath(folder, "/") ? files.filter((f) => inside(f.folder)) : files;
      return ok(`Found ${shown.length} file(s). Folders: ${folders.join(", ") || "none"}.`, { files: shown, folders });
    }),
  );

  server.registerTool(
    "get_file_info",
    {
      description: "Get metadata for one file by name (and optional folder).",
      inputSchema: { name: z.string(), folder: z.string().optional() },
    },
    reporting("read file info", async ({ name, folder }: { name: string; folder?: string }) => {
      const resolved = await resolveFile(name, folder);
      if ("error" in resolved) return resolved.error;
      const f = resolved.file;
      const file = { ...publicView(f), uploadedAt: f.uploadedAt };
      return ok(`File "${file.name}" (${file.size} bytes) in ${file.folder}.`, { file });
    }),
  );

  // ── Files in and out (always on, like create_*) ───────
  server.registerTool(
    "upload_file",
    {
      description:
        "Upload a file from the computer running this server to the user's Formstr Drive. It is encrypted before " +
        "it leaves the computer, stored on a Blossom server and shows up in drive.formstr.app. Only upload files " +
        "the user asked for. `path` is absolute; `name` defaults to the file's name, `folder` to the root. The " +
        "user's preferred server is used unless `server` (an https:// Blossom URL) names another; if they have none, ask them.",
      inputSchema: {
        path: z.string(),
        name: z.string().min(1).optional(),
        folder: z.string().optional(),
        type: z.string().min(1).optional(),
        server: z.string().url().startsWith("https://").optional(),
      },
    },
    reporting(
      "upload the file",
      async (
        { path, name, folder, type, server: only }: { path: string; name?: string; folder?: string; type?: string; server?: string },
        ctx: ToolCtx,
      ) => {
        if (!ctx.files) return fail(NO_FILESYSTEM, "NO_FILESYSTEM");
        const local = await ctx.files.read(path);
        const finalName = name ?? local.name;
        const { alreadyThere, relaysAccepted, relaysTotal, ...file } = await driveFiles.uploadDriveFile({
          bytes: local.bytes,
          name: finalName,
          type: type ?? guessType(finalName),
          ...(folder !== undefined ? { folder } : {}),
          ...(only !== undefined ? { server: only } : {}),
        });
        const where = `${file.folder} on ${file.servers.join(", ")}`;
        return ok(
          alreadyThere
            ? `This file is already in the drive as "${file.name}", in ${where}. Nothing was uploaded.`
            : `Uploaded "${file.name}" (${file.size} bytes, encrypted) to ${where}. ${relaysAccepted}/${relaysTotal} relays list it.`,
          { file, alreadyThere },
        );
      },
    ),
  );

  server.registerTool(
    "download_file",
    {
      description:
        "Download a file from the user's Formstr Drive, decrypt it and save it on the computer running this server. " +
        "`saveTo` is the absolute path of the new file; an existing file is never overwritten.",
      inputSchema: { name: z.string(), saveTo: z.string(), folder: z.string().optional() },
    },
    reporting(
      "download the file",
      async ({ name, saveTo, folder }: { name: string; saveTo: string; folder?: string }, ctx: ToolCtx) => {
        if (!ctx.files) return fail(NO_FILESYSTEM, "NO_FILESYSTEM");
        const resolved = await resolveFile(name, folder);
        if ("error" in resolved) return resolved.error;
        const bytes = await driveFiles.downloadDriveFile(resolved.file);
        const path = await ctx.files.create(saveTo, bytes);
        return ok(`Saved "${name}" (${bytes.byteLength} bytes) to ${path}.`, { path, size: bytes.byteLength });
      },
    ),
  );

  // ── Gated (destructive) ───────────────────────────────
  write = true;

  server.registerTool(
    "delete_file",
    {
      description:
        "Remove a file from your drive index by name. This is a soft delete: the encrypted " +
        "blob stays on the Blossom server (unreadable without your key) — only the drive " +
        "listing forgets it. Requires confirm:true.",
      inputSchema: {
        name: z.string(),
        folder: z.string().optional(),
        confirm: z.boolean().optional(),
      },
    },
    reporting("delete the file", async ({ name, folder, confirm }: { name: string; folder?: string; confirm?: boolean }) => {
      const blocked = requireConfirm("delete_file", { confirm }, `deletes file "${name}"`);
      if (blocked) return blocked;
      const resolved = await resolveFile(name, folder);
      if ("error" in resolved) return resolved.error;
      await driveFiles.removeDriveFile(resolved.file);
      return ok(
        `Removed "${name}" from your drive index. The encrypted blob remains on the ` +
          `Blossom server; it is unreadable without your key.`,
      );
    }),
  );

  server.registerTool(
    "rename_file",
    {
      description: "Rename a file in your drive. Requires confirm:true.",
      inputSchema: {
        name: z.string(),
        newName: z.string(),
        folder: z.string().optional(),
        confirm: z.boolean().optional(),
      },
    },
    reporting("rename the file", async ({
      name,
      newName,
      folder,
      confirm,
    }: {
      name: string;
      newName: string;
      folder?: string;
      confirm?: boolean;
    }) => {
      const blocked = requireConfirm(
        "rename_file",
        { confirm },
        `renames "${name}" to "${newName}"`,
      );
      if (blocked) return blocked;
      const resolved = await resolveFile(name, folder);
      if ("error" in resolved) return resolved.error;
      await driveFiles.renameDriveFile(resolved.file, newName);
      return ok(`Renamed "${name}" to "${newName}".`);
    }),
  );

  server.registerTool(
    "move_file",
    {
      description: "Move a file to a different folder in your drive. Requires confirm:true.",
      inputSchema: {
        name: z.string(),
        newFolder: z.string(),
        folder: z.string().optional(),
        confirm: z.boolean().optional(),
      },
    },
    reporting("move the file", async ({
      name,
      newFolder,
      folder,
      confirm,
    }: {
      name: string;
      newFolder: string;
      folder?: string;
      confirm?: boolean;
    }) => {
      const blocked = requireConfirm("move_file", { confirm }, `moves "${name}" to ${newFolder}`);
      if (blocked) return blocked;
      const resolved = await resolveFile(name, folder);
      if ("error" in resolved) return resolved.error;
      await driveFiles.moveDriveFile(resolved.file, newFolder);
      return ok(`Moved "${name}" to ${newFolder}.`);
    }),
  );

  return tools;
}
