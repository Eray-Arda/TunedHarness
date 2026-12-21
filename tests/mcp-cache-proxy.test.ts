import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
  type Dirent,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { McpCacheConfig } from "../src/config.js";
import {
  descriptionKey, entryPath, lockPath, normaliseArgs, readStats, resultKey, writeEntry,
  type DescriptionEntry, type ResultEntry,
} from "../src/mcp-cache-store.js";

const ROOT = resolve(import.meta.dirname, "..");
const PROXY = join(ROOT, "dist", "mcp-cache.js");
const FAKE = join(ROOT, "tests", "fixtures", "fake-mcp-server.mjs");
const UPSTREAM = { command: "node", args: [FAKE] };
const DEFAULT_CACHE: McpCacheConfig = {
  ttlHours: 168,
  tools: { summarize: 0 },
  ignoreCaseArgs: ["query"],
};

let dirs: string[] = [];
let clients: Client[] = [];

afterEach(async () => {
  while (clients.length) {
    const client = clients.pop()!;
    try {
      await client.close();
    } catch { /* already closed */ }
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function envRecord(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

async function close(client: Client): Promise<void> {
  clients = clients.filter((c) => c !== client);
  try {
    await client.close();
  } catch { /* already closed */ }
}

type ToolResult = { isError?: boolean; content: Array<{ type: string; text?: string }> };

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as unknown as ToolResult;
}

function text(result: ToolResult): string {
  return result.content.map((c) => c.text ?? "").join("");
}

function calls(log: string[], tool: string): number {
  return log.filter((line) => line.startsWith(`call ${tool} `)).length;
}

function starts(log: string[]): number {
  return log.filter((line) => line === "start").length;
}

function searchKey(args: Record<string, unknown>): string {
  return resultKey(UPSTREAM, "search", normaliseArgs(args, DEFAULT_CACHE.ignoreCaseArgs));
}

function writeLock(cacheDir: string, key: string, pid: number): string {
  const file = lockPath(cacheDir, key);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, String(pid));
  return file;
}

function allFiles(dir: string): string[] {
  const out: string[] = [];
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...allFiles(path));
    else out.push(path);
  }
  return out;
}

interface ConnectOptions {
  cache?: McpCacheConfig;
  cacheDir?: string;
  waitMs?: number;
  pollMs?: number;
  env?: Record<string, string>;
  stderr?: "pipe" | "inherit";
  upstreamArgs?: string[];
}

function makeHarness(opts: { cache?: McpCacheConfig } = {}) {
  const root = tmp("th-mcp-proxy-");
  const cacheDir = join(root, "mcp-cache");
  const logFile = join(root, "fake.log");
  let configCount = 0;

  async function connect(extra: ConnectOptions = {}) {
    const config: Record<string, unknown> = {
      server: "brave",
      cacheDir: extra.cacheDir ?? cacheDir,
      cache: extra.cache ?? opts.cache ?? DEFAULT_CACHE,
    };
    if (extra.waitMs !== undefined) config.waitMs = extra.waitMs;
    if (extra.pollMs !== undefined) config.pollMs = extra.pollMs;
    const configFile = join(root, `proxy-${configCount++}.json`);
    writeFileSync(configFile, JSON.stringify(config));

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        PROXY,
        "--config",
        configFile,
        "--",
        UPSTREAM.command,
        ...UPSTREAM.args,
        ...(extra.upstreamArgs ?? []),
      ],
      env: { ...envRecord(), FAKE_MCP_LOG: logFile, ...extra.env },
      stderr: extra.stderr ?? "inherit",
    });
    const client = new Client({ name: "proxy-test", version: "0.0.0" });
    await client.connect(transport);
    clients.push(client);
    return { client, transport };
  }

  function log(): string[] {
    try {
      return readFileSync(logFile, "utf8").split("\n").filter((line) => line.length > 0);
    } catch {
      return [];
    }
  }

  return { root, cacheDir, logFile, connect, log };
}

describe("mcp cache proxy", { timeout: 20_000 }, () => {
  it("miss then hit across processes", async () => {
    const h = makeHarness();
    const a = await h.connect();
    const first = await call(a.client, "search", { query: "React Hooks" });
    expect(first.isError).toBeFalsy();
    expect(text(first)).toBe("result:React Hooks:0:noenv");
    await close(a.client);

    const b = await h.connect();
    const second = await call(b.client, "search", { query: "  react hooks " });
    expect(second.isError).toBeFalsy();
    expect(text(second)).toBe(text(first));
    await close(b.client);

    expect(calls(h.log(), "search")).toBe(1);
  });

  it("second process with a fresh description never starts upstream", async () => {
    const h = makeHarness();
    const a = await h.connect();
    await call(a.client, "search", { query: "warm" });
    await close(a.client);

    const b = await h.connect();
    const listed = await b.client.listTools();
    expect(listed.tools.length).toBeGreaterThan(0);
    await call(b.client, "search", { query: "warm" });
    await close(b.client);

    expect(starts(h.log())).toBe(1);
    expect(calls(h.log(), "search")).toBe(1);
  });

  it("listTools and instructions come from upstream", async () => {
    const h = makeHarness();
    const a = await h.connect();
    const { tools } = await a.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["empty", "fail", "search", "summarize"]);
    expect(a.client.getInstructions()).toBe("fake instructions");
    expect(a.client.getServerCapabilities()).toEqual({ tools: { listChanged: false } });
    await close(a.client);
  });

  it("expired entries are refreshed", async () => {
    const h = makeHarness({ cache: { ...DEFAULT_CACHE, ttlHours: 0.0001 } });
    const a = await h.connect();
    const first = await call(a.client, "search", { query: "freshness" });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const second = await call(a.client, "search", { query: "freshness" });
    await close(a.client);

    expect(text(first)).toBe("result:freshness:0:noenv");
    expect(text(second)).toBe(text(first));
    expect(calls(h.log(), "search")).toBe(2);
  });

  it("thrown errors are returned and not stored", async () => {
    const h = makeHarness();
    const a = await h.connect();
    const first = await call(a.client, "fail", { query: "rate-limited" });
    const second = await call(a.client, "fail", { query: "rate-limited" });
    await close(a.client);

    for (const result of [first, second]) {
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("429");
    }
    expect(calls(h.log(), "fail")).toBe(2);
  });

  it("isError results are not stored", async () => {
    const h = makeHarness();
    const a = await h.connect();
    const first = await call(a.client, "empty", { query: "nothing" });
    const second = await call(a.client, "empty", { query: "nothing" });
    await close(a.client);

    expect(first.isError).toBe(true);
    expect(second.isError).toBe(true);
    expect(calls(h.log(), "empty")).toBe(2);
  });

  it("TTL 0 bypasses the cache", async () => {
    const h = makeHarness();
    const a = await h.connect();
    const first = await call(a.client, "summarize", { key: "k" });
    const second = await call(a.client, "summarize", { key: "k" });
    await close(a.client);

    expect(text(first)).toBe("summary:k");
    expect(text(second)).toBe("summary:k");
    expect(calls(h.log(), "summarize")).toBe(2);
    const stats = readStats(h.cacheDir);
    expect(stats.reduce((sum, day) => sum + day.hits + day.misses, 0)).toBe(0);
    const key = resultKey(UPSTREAM, "summarize", normaliseArgs({ key: "k" }, ["query"]));
    expect(existsSync(entryPath(h.cacheDir, key))).toBe(false);
  });

  it("concurrent identical queries make one upstream call", async () => {
    const h = makeHarness();
    const delay = { FAKE_MCP_DELAY_MS: "800" };
    const a = await h.connect({ env: delay, stderr: "pipe" });
    const b = await h.connect({ env: delay, stderr: "pipe" });
    const stderrA: string[] = [];
    const stderrB: string[] = [];
    a.transport.stderr?.on("data", (chunk: Buffer | string) => stderrA.push(chunk.toString()));
    b.transport.stderr?.on("data", (chunk: Buffer | string) => stderrB.push(chunk.toString()));
    const [ra, rb] = await Promise.all([
      call(a.client, "search", { query: "same" }),
      call(b.client, "search", { query: "same" }),
    ]);
    await close(a.client);
    await close(b.client);

    expect(ra.isError).toBeFalsy();
    expect(rb.isError).toBeFalsy();
    expect(text(ra)).toBe("result:same:0:noenv");
    expect(text(rb)).toBe(text(ra));
    expect(calls(h.log(), "search")).toBe(1);
    const stderr = stderrA.join("") + stderrB.join("");
    expect(stderr).not.toContain("mcp-cache:");
    expect(stderr).not.toContain("without a lock");
  });

  it("an expired leftover is not served while another process refreshes", async () => {
    const h = makeHarness();
    const key = searchKey({ query: "x" });
    const now = Date.now();
    const stale: ResultEntry = {
      kind: "result",
      server: "brave",
      tool: "search",
      args: { query: "x" },
      storedAt: now - 10_000,
      expiresAt: now - 1000,
      result: { content: [{ type: "text", text: "stale" }] },
    };
    writeEntry(h.cacheDir, key, stale);

    const delay = { FAKE_MCP_DELAY_MS: "800" };
    const a = await h.connect({ env: delay });
    const b = await h.connect({ env: delay });
    const [ra, rb] = await Promise.all([
      call(a.client, "search", { query: "x" }),
      call(b.client, "search", { query: "x" }),
    ]);
    await close(a.client);
    await close(b.client);

    expect(text(ra)).not.toContain("stale");
    expect(text(rb)).not.toContain("stale");
    expect(text(ra)).toBe("result:x:0:noenv");
    expect(text(rb)).toBe("result:x:0:noenv");
    expect(calls(h.log(), "search")).toBe(1);
  });

  it("stale lock from a dead pid is taken over", async () => {
    const h = makeHarness();
    const key = searchKey({ query: "takeover" });
    writeLock(h.cacheDir, key, 2147483646);

    const a = await h.connect({ waitMs: 60000 });
    const started = Date.now();
    const result = await call(a.client, "search", { query: "takeover" });
    const elapsed = Date.now() - started;
    await close(a.client);

    expect(text(result)).toBe("result:takeover:0:noenv");
    expect(elapsed).toBeLessThan(5000);
    expect(calls(h.log(), "search")).toBe(1);
  });

  it("a live lock is waited out, then the call is made unlocked", async () => {
    const h = makeHarness();
    const key = searchKey({ query: "locked" });
    writeLock(h.cacheDir, key, process.pid);

    const a = await h.connect({ waitMs: 1500, pollMs: 100 });
    const started = Date.now();
    const first = await call(a.client, "search", { query: "locked" });
    const elapsed = Date.now() - started;

    expect(text(first)).toBe("result:locked:0:noenv");
    expect(elapsed).toBeGreaterThanOrEqual(1400);
    expect(elapsed).toBeLessThan(5000);
    expect(calls(h.log(), "search")).toBe(1);

    const b = await h.connect();
    const second = await call(b.client, "search", { query: "locked" });
    expect(text(second)).toBe("result:locked:0:noenv");
    await close(a.client);
    await close(b.client);
    expect(calls(h.log(), "search")).toBe(1);
  });

  it("changing upstream args gives a fresh cache", async () => {
    const h = makeHarness();
    const a = await h.connect();
    const first = await call(a.client, "search", { query: "variant" });
    await close(a.client);

    const b = await h.connect({ upstreamArgs: ["--variant", "b"] });
    const second = await call(b.client, "search", { query: "variant" });
    await close(b.client);

    expect(text(first)).toBe("result:variant:0:noenv");
    expect(text(second)).toBe("result:variant:0:noenv");
    expect(calls(h.log(), "search")).toBe(2);
  });

  it("upstream sees the proxy's environment", async () => {
    const h = makeHarness();
    const a = await h.connect({ env: { FAKE_MCP_SECRET: "s3cret" } });
    const result = await call(a.client, "search", { query: "env" });
    await close(a.client);

    expect(text(result).endsWith(":env")).toBe(true);
    const files = allFiles(h.cacheDir);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(readFileSync(file, "utf8")).not.toContain("s3cret");
    }
  });

  it("upstream stderr noise does not break the connection", async () => {
    const h = makeHarness();
    const a = await h.connect({ stderr: "pipe" });
    const chunks: string[] = [];
    a.transport.stderr?.on("data", (chunk: Buffer | string) => chunks.push(chunk.toString()));
    const result = await call(a.client, "search", { query: "noise" });
    await close(a.client);

    expect(text(result)).toBe("result:noise:0:noenv");
    expect(chunks.join("")).toContain("fake-mcp-server");
  });

  it("stats record hits and misses", async () => {
    const h = makeHarness();
    const a = await h.connect();
    await call(a.client, "search", { query: "stats" });
    await call(a.client, "search", { query: "stats" });
    await close(a.client);

    const stats = readStats(h.cacheDir);
    expect(stats[0]).toMatchObject({ hits: 1, misses: 1 });
  });

  it("unwritable cache dir still answers from upstream", async () => {
    const h = makeHarness();
    const blocker = join(h.root, "file.txt");
    writeFileSync(blocker, "not a directory\n");
    const badCacheDir = join(blocker, "cache");
    const a = await h.connect({ cacheDir: badCacheDir });
    const result = await call(a.client, "search", { query: "fallback" });
    await close(a.client);

    expect(result.isError).toBeFalsy();
    expect(text(result)).toBe("result:fallback:0:noenv");
  });

  it("upstream that fails to list tools is retried on the next start", async () => {
    const h = makeHarness();
    const marker = join(h.root, "fail-list-once");
    const now = Date.now();
    const description: DescriptionEntry = {
      kind: "description",
      server: "brave",
      storedAt: now,
      expiresAt: now + 3_600_000,
      serverInfo: { name: "fake-mcp-server", version: "1.0.0" },
      instructions: "fake instructions",
      tools: [],
    };
    writeEntry(h.cacheDir, descriptionKey(UPSTREAM), description);

    const a = await h.connect({ env: { FAKE_MCP_FAIL_LIST_ONCE: marker } });
    const first = await call(a.client, "search", { query: "retry" });
    expect(first.isError).toBe(true);
    const second = await call(a.client, "search", { query: "retry" });
    await close(a.client);

    expect(second.isError).toBeFalsy();
    expect(text(second)).toBe("result:retry:0:noenv");
    expect(calls(h.log(), "search")).toBe(1);
    expect(starts(h.log())).toBe(2);
    expect(existsSync(marker)).toBe(true);
  });

  it("stdin close during a slow start exits 0", async () => {
    const h = makeHarness();
    const configFile = join(h.root, "slow-start.json");
    writeFileSync(
      configFile,
      JSON.stringify({ server: "brave", cacheDir: h.cacheDir, cache: DEFAULT_CACHE }),
    );
    const child = spawn(
      process.execPath,
      [PROXY, "--config", configFile, "--", UPSTREAM.command, ...UPSTREAM.args],
      {
        env: { ...envRecord(), FAKE_MCP_LOG: h.logFile, FAKE_MCP_START_DELAY_MS: "3000" },
        stdio: ["pipe", "ignore", "ignore"],
      },
    );
    const exitPromise = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
    });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("proxy did not exit within 6 s"));
      }, 6000);
    });

    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const closedAt = Date.now();
      child.stdin?.end();
      const code = await Promise.race([exitPromise, timeout]);
      expect(code).toBe(0);
      expect(Date.now() - closedAt).toBeLessThan(6000);
    } finally {
      if (timer) clearTimeout(timer);
    }
  });
});
