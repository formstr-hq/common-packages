import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSigner } from "@formstr/signer";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, it, expect, beforeAll } from "vitest";

import { createKeystoreStorage } from "../src/auth/kvStore";
import { buildServer } from "../src/server";

// The server now boots from the encrypted keystore (no plaintext nsec). Seed a
// temp keystore with an ncryptsec account and unlock it at boot via the passphrase
// envs — the same headless path operators use.
const NCRYPTSEC_PASS = "ncryptsec-boot-pass";
const bootEnv: Record<string, string> = {
  FORMSTR_MCP_KEYSTORE: "file",
  FORMSTR_MCP_CONFIG_DIR: mkdtempSync(join(tmpdir(), "fmcp-smoke-")),
  FORMSTR_MCP_PASSPHRASE: "file-backend-pass",
  FORMSTR_MCP_NCRYPTSEC_PASSPHRASE: NCRYPTSEC_PASS,
};

beforeAll(async () => {
  Object.assign(process.env, bootEnv);
  const signer = createSigner({ storage: await createKeystoreStorage(), appName: "smoke-test" });
  await signer.createAccount(NCRYPTSEC_PASS);
});

function spawnEnv(): Record<string, string> {
  const base = Object.fromEntries(
    Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
  );
  return { ...base, ...bootEnv };
}

async function toolNames(args: string[]): Promise<Set<string>> {
  const transport = new StdioClientTransport({
    command: "node",
    args: ["dist/index.js", ...args],
    env: spawnEnv(),
  });
  const client = new Client({ name: "test", version: "0.0.1" });
  await client.connect(transport);
  const { tools } = await client.listTools();
  await client.close();
  return new Set(tools.map((t) => t.name));
}

describe("smoke: stdio handshake", () => {
  it("read-only mode hides gated tools", async () => {
    const names = await toolNames([]);
    expect(names.has("list_forms")).toBe(true);
    expect(names.has("create_form")).toBe(true);
    expect(names.has("import_form_from_naddr")).toBe(true); // writes only to your own list
    expect(names.has("upload_file")).toBe(true);
    expect(names.has("download_file")).toBe(true);
    expect(names.has("delete_form")).toBe(false);
    expect(names.has("submit_form_response")).toBe(false);
    expect(names.has("update_form")).toBe(false);
    expect(names.has("share_form")).toBe(false);
  }, 30_000);

  it("mentions Drive only when its tools are there", async () => {
    const instructions = async (args: string[]) => {
      const client = new Client({ name: "test", version: "0.0.1" });
      await client.connect(new StdioClientTransport({ command: "node", args: ["dist/index.js", ...args], env: spawnEnv() }));
      const text = client.getInstructions();
      await client.close();
      return text;
    };
    expect(await instructions([])).toContain("upload_file");
    expect(await instructions(["--modules", "pages"])).not.toContain("upload_file");
  }, 30_000);

  it("exits when the host closes stdin", async () => {
    const child = spawn("node", ["dist/index.js"], { env: spawnEnv(), stdio: ["pipe", "ignore", "pipe"] });
    try {
      const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
      await new Promise<void>((resolve) => {
        child.stderr.on("data", (d) => String(d).includes("running on stdio") && resolve());
      });
      child.stdin.end();
      expect(await exited).toBe(0);
    } finally {
      child.kill("SIGKILL");
    }
  }, 15_000);

  it("--modules pages lists only Pages tools (no mail tools)", async () => {
    const names = await toolNames(["--modules", "pages", "--allow-writes"]);
    expect(names.has("publish_page")).toBe(true);
    expect(names.has("read_page")).toBe(true);
    expect(names.has("update_page")).toBe(true);
    expect(names.has("list_mail")).toBe(false);
    expect(names.has("send_mail")).toBe(false);
    expect(names.has("list_forms")).toBe(false);
  }, 30_000);

  it("--modules=pages (equals form) also registers only Pages tools", async () => {
    const names = await toolNames(["--modules=pages", "--allow-writes"]);
    expect(names.has("publish_page")).toBe(true);
    expect(names.has("read_page")).toBe(true);
    expect(names.has("list_mail")).toBe(false);
    expect(names.has("list_forms")).toBe(false);
  }, 30_000);

  it("--allow-writes exposes gated tools", async () => {
    const names = await toolNames(["--allow-writes"]);
    expect(names.has("delete_form")).toBe(true);
    expect(names.has("update_form")).toBe(true);
    expect(names.has("share_form")).toBe(true);
    expect(names.has("rsvp_event")).toBe(true);
    expect(names.has("submit_poll_response")).toBe(true);
  }, 30_000);

  it("rejects unknown tool parameters instead of silently stripping them", async () => {
    // Regression: update_calendar_event once silently ignored a
    // registrationFormRef argument (the SDK's default parse strips unknown
    // keys), so the call "succeeded" without attaching anything. The server
    // now registers strict schemas — an unknown key must be an InvalidParams
    // error that names it, and it must fail BEFORE the handler runs (no
    // relay traffic, hence no network needed for this call).
    const transport = new StdioClientTransport({
      command: "node",
      args: ["dist/index.js", "--allow-writes"],
      env: spawnEnv(),
    });
    const client = new Client({ name: "test", version: "0.0.1" });
    await client.connect(transport);
    try {
      const res = (await client.callTool({
        name: "update_calendar_event",
        arguments: { coordinate: "31923:pk:d", notARealParameter: "x", confirm: true },
      })) as { isError?: boolean; content: Array<{ type: string; text: string }> };
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("notARealParameter");
      expect(res.content[0].text).toMatch(/Unrecognized|Invalid/);
    } finally {
      await client.close();
    }
  }, 30_000);
});

describe("buildServer", () => {
  const count = (s: ReturnType<typeof buildServer>): number =>
    Object.keys(
      (s as unknown as { _registeredTools?: Record<string, unknown> })._registeredTools ?? {},
    ).length;

  it("registers fewer tools in read-only mode than with writes", () => {
    const ro = buildServer({ allowWrites: false });
    const rw = buildServer({ allowWrites: true });
    expect(count(rw)).toBeGreaterThan(count(ro));
  });

  it("registers all 99 tools with writes enabled", () => {
    expect(count(buildServer({ allowWrites: true }))).toBe(99);
  });

  it("--modules pages exposes only Pages tools (no mail or forms)", () => {
    const s = buildServer({ allowWrites: true, modules: ["pages"] });
    const names = Object.keys(
      (s as unknown as { _registeredTools?: Record<string, unknown> })._registeredTools ?? {},
    );
    expect(names).toHaveLength(20);
    expect(names).toContain("publish_page");
    expect(names).toContain("read_page");
    expect(names).not.toContain("list_mail");
    expect(names).not.toContain("send_mail");
    expect(names).not.toContain("list_forms");
  });

  it("passes server instructions on initialize", async () => {
    const transport = new StdioClientTransport({
      command: "node",
      args: ["dist/index.js"],
      env: spawnEnv(),
    });
    const client = new Client({ name: "test", version: "0.0.1" });
    await client.connect(transport);
    try {
      const instructions = client.getInstructions() ?? "";
      expect(instructions).toContain("publish_page");
      expect(instructions).toMatch(/never publish/i);
      expect(instructions).toMatch(/address/i);
    } finally {
      await client.close();
    }
  }, 30_000);
});
