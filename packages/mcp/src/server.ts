import { toolRegistry, type ToolCtx, type ToolResult } from "@formstr/agent";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { readInstalledVersion } from "./version";

/** Short server-level guidance sent in the MCP initialize handshake. */
export const SERVER_INSTRUCTIONS =
  "Formstr tools work on the person's encrypted Formstr data and Pages documents on Nostr. " +
  "Use Pages when asked to write research, plans, reports, specs or anything another person " +
  "should read: publish it with publish_page (reuse the returned address to update the same " +
  "page and keep its link), and open shared Pages with read_page. Never publish passwords, " +
  "keys, tokens, .env contents or customers' personal data. publish_page only reports success " +
  "after at least two relays return the new version; if it fails, keep the file and report the " +
  "failure honestly. Read/list before updating or deleting, and do not pass confirm:true for a " +
  "gated action without the person's agreement.";

/** Added only when the Drive tools are registered, so a Pages-only agent isn't told about tools it lacks. */
export const DRIVE_INSTRUCTIONS =
  " Use Drive to store or fetch files: upload_file encrypts a file from this computer and puts it in " +
  "the person's Formstr Drive (Blossom), download_file saves one back, browse_files lists them.";

/**
 * Map a neutral `ToolResult` to the SDK's `CallToolResult`. The error code is folded
 * back into the text (`"message (CODE)"`) to preserve the exact body external MCP
 * clients saw before the agent extraction.
 */
function adapt(r: ToolResult): CallToolResult {
  const text = r.ok || r.errorCode === undefined ? r.text : `${r.text} (${r.errorCode})`;
  return {
    content: [{ type: "text", text }],
    ...(r.data !== undefined ? { structuredContent: r.data as Record<string, unknown> } : {}),
    ...(r.ok ? {} : { isError: true }),
  };
}

export function buildServer(ctx: ToolCtx): McpServer {
  const allowedModules = ctx.modules ? new Set(ctx.modules) : null;
  const hasDrive = !allowedModules || allowedModules.has("drive");
  const server = new McpServer(
    { name: "formstr", version: readInstalledVersion() },
    { instructions: SERVER_INSTRUCTIONS + (hasDrive ? DRIVE_INSTRUCTIONS : "") },
  );
  for (const t of toolRegistry) {
    if (allowedModules && !allowedModules.has(t.module)) continue;
    if (t.write && !ctx.allowWrites) continue;
    server.registerTool(
      t.name,
      // Strict object, not the raw shape: the SDK's own parse would silently
      // STRIP unknown keys before our handler runs, so a misspelled parameter
      // looked accepted while doing nothing. Strict makes it an InvalidParams
      // error the model can react to (and advertises additionalProperties:false).
      { description: t.description, inputSchema: z.object(t.inputSchema).strict() },
      async (args: unknown) => adapt(await t.handler(args, ctx)),
    );
  }
  return server;
}

export async function startStdio(ctx: ToolCtx): Promise<void> {
  const server = buildServer(ctx);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
