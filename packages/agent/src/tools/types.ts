import type { z } from "zod";

import type { ToolResult } from "../result";

/**
 * Local file access, for hosts that have a filesystem. The agent package is DOM- and Node-free, so the
 * host supplies this; tools that need it report NO_FILESYSTEM when it is missing.
 */
export interface LocalFiles {
  /** Reads a whole regular file. Throws with a readable message when it can't, or it is too large. */
  read(path: string): Promise<{ bytes: Uint8Array; name: string }>;
  /** Creates a file and returns its full path. Must refuse to overwrite an existing one. */
  create(path: string, bytes: Uint8Array): Promise<string>;
}

/** Execution context passed to every tool handler. */
export interface ToolCtx {
  /** When false, the stdio MCP does not register `write` tools. The app sets true. */
  allowWrites: boolean;
  /** When set, only register tools from these modules. Omit for every module. */
  modules?: readonly ToolModule[];
  /** The host's local files. Omit in hosts without a filesystem (the browser). */
  files?: LocalFiles;
}

/** Every module a tool can belong to. Hosts use it to expose a subset of the registry. */
export const TOOL_MODULES = [
  "forms",
  "calendar",
  "pages",
  "polls",
  "drive",
  "mail",
  "kanban",
  "sheets",
] as const;

/** The module a tool belongs to. */
export type ToolModule = (typeof TOOL_MODULES)[number];

/** A tool as its own module file declares it, before the registry stamps `module`. */
export interface ToolDef {
  name: string;
  description: string;
  /** zod raw shape — same value MCP's registerTool takes as `inputSchema`. */
  inputSchema: z.ZodRawShape;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (args: any, ctx: ToolCtx) => Promise<ToolResult>;
  /** Mutating/outward tool — stdio MCP registers it only when allowWrites. */
  write?: boolean;
}

export interface ToolEntry extends ToolDef {
  /**
   * Which module owns this tool. Required, and stamped in `tools/index.ts` at
   * the one place the per-module arrays are combined — so a host that exposes
   * only some modules (the web app ships Forms/Calendar/Drive, while the MCP
   * server ships everything) can filter without a tool ever going untagged.
   */
  module: ToolModule;
}
