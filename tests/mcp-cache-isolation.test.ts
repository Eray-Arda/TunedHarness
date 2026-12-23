import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildHelperLaunch } from "../src/profiles.js";

const ROOT = resolve(import.meta.dirname, "..");
const PROXY = join(ROOT, "dist", "mcp-cache.js");
const FAKE = join(ROOT, "tests", "fixtures", "fake-mcp-server.mjs");
const CACHE = { ttlHours: 168, tools: {}, ignoreCaseArgs: [] };

let dirs: string[] = [];
let pids: number[] = [];
afterEach(() => {
  for (const pid of pids.splice(0)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "th-mcp-iso-"));
  dirs.push(dir);
  return dir;
}

function env(extra: Record<string, string> = {}): Record<string, string> {
  return { ...(process.env as Record<string, string>), ...extra };
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitGone(pid: number): Promise<boolean> {
  const deadline = Date.now() + 4000;
  while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  return !alive(pid);
}

function proxyArgs(root: string, config: Record<string, unknown>, upstream: string[]): string[] {
  const file = join(root, "proxy.json");
  writeFileSync(file, JSON.stringify({ server: "s", cacheDir: join(root, "cache"), cache: CACHE, ...config }));
  return [PROXY, "--config", file, "--", process.execPath, ...upstream];
}

async function search(args: string[], childEnv: Record<string, string>): Promise<void> {
  const client = new Client({ name: "iso", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args, env: childEnv }));
  try {
    await client.callTool({ name: "search", arguments: { query: "q" } });
  } finally {
    await client.close();
  }
}

function walk(dir: string): { path: string; dir: boolean }[] {
  return [{ path: dir, dir: true }, ...readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [{ path: join(dir, e.name), dir: false }])];
}

/** A wrapper (like npx) that leaves a grandchild which ignores stdin EOF, then runs `body`. */
function wrapper(root: string, body: string): { script: string; pid: () => number } {
  const script = join(root, "wrapper.mjs");
  const pidFile = join(root, "grandchild.pid");
  writeFileSync(script, `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const c = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
c.unref();
writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
${body}
`);
  return {
    script,
    pid: () => {
      const pid = Number(readFileSync(pidFile, "utf8"));
      pids.push(pid);
      return pid;
    },
  };
}

describe("cache key scope", { timeout: 20_000 }, () => {
  it("separates declared env values, shares equal ones, and never writes them", async () => {
    const root = tmp();
    const log = join(root, "fake.log");
    const args = proxyArgs(root, { envNames: ["ISO_KEY"] }, [FAKE]);
    for (const value of ["account-one-value", "account-two-value", "account-one-value"]) {
      await search(args, env({ FAKE_MCP_LOG: log, ISO_KEY: value }));
    }
    const calls = readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("call search"));
    expect(calls).toHaveLength(2);
    for (const f of walk(join(root, "cache")).filter((f) => !f.dir)) {
      expect(readFileSync(f.path, "utf8")).not.toContain("account-");
    }
  });

  it.skipIf(process.platform === "win32")("creates private directories and files", async () => {
    const root = tmp();
    mkdirSync(join(root, "cache"), { mode: 0o755 });
    await search(proxyArgs(root, {}, [FAKE]), env());
    const all = walk(join(root, "cache"));
    expect(all.filter((f) => !f.dir).length).toBeGreaterThanOrEqual(3);
    for (const f of all) expect([f.path, statSync(f.path).mode & 0o777]).toEqual([f.path, f.dir ? 0o700 : 0o600]);
  });

  it("launch config scopes only project-local servers to the main repo root", () => {
    const repo = tmp();
    const worktree = join(repo, ".harness", "worktrees", "j");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(repo, "server.js"), "");
    const server = (command: string, args: string[]) => ({ command, args, env: ["ISO_KEY"], cache: CACHE });
    const launch = buildHelperLaunch({
      profileName: "p", profile: { backend: "opencode-go", model: "m" }, role: "coder",
      worktree, gitCommonDir: join(repo, ".git"), prompt: "x", effort: "high",
      env: { HARNESS_HOME: tmp(), OPENCODE_API_KEY: "k", ISO_KEY: "iso-secret-value" },
      helper: {
        timeoutMinutes: 1, stallMinutes: 1, allowedDomains: [], web: true, allowLocalBinding: false,
        mcpServers: { local: server("node", ["server.js"]), shared: server("npx", ["-y", "some-package@1"]) },
      },
    });
    const mcp = JSON.parse(readFileSync(launch.args[launch.args.indexOf("--mcp-config") + 1], "utf8"));
    const config = (name: string) => readFileSync(mcp.mcpServers[name].args[2], "utf8");
    expect(JSON.parse(config("local"))).toMatchObject({ envNames: ["ISO_KEY"], repoScope: repo });
    expect(JSON.parse(config("shared")).repoScope).toBeUndefined();
    expect(config("local")).not.toContain("iso-secret-value");
  });

  it("repoScope changes the key", async () => {
    const root = tmp();
    const log = join(root, "fake.log");
    for (const repoScope of ["/repo/a", "/repo/b", "/repo/a"]) {
      await search(proxyArgs(root, { repoScope }, [FAKE]), env({ FAKE_MCP_LOG: log }));
    }
    const calls = readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("call search"));
    expect(calls).toHaveLength(2);
  });
});

describe.skipIf(process.platform === "win32")("proxy upstream lifecycle", { timeout: 20_000 }, () => {
  it("kills the wrapper's grandchildren on shutdown and forwards upstream stderr", async () => {
    const root = tmp();
    const w = wrapper(root, `await import(${JSON.stringify(FAKE)});`);
    const transport = new StdioClientTransport({
      command: process.execPath, args: proxyArgs(root, {}, [w.script]), env: env(), stderr: "pipe",
    });
    let stderr = "";
    transport.stderr!.on("data", (c) => { stderr += String(c); });
    const client = new Client({ name: "iso", version: "0" });
    await client.connect(transport);
    const grandchild = w.pid();
    await client.close();
    expect(await waitGone(grandchild)).toBe(true);
    expect(stderr).toContain("fake-mcp-server: started");
  });

  it("closes the upstream and exits 1 when startup fails", async () => {
    const root = tmp();
    const w = wrapper(root, "process.exit(3);");
    const child = spawn(process.execPath, proxyArgs(root, {}, [w.script]), { stdio: ["pipe", "ignore", "ignore"] });
    const code = await new Promise((r) => child.once("exit", r));
    expect(code).toBe(1);
    expect(await waitGone(w.pid())).toBe(true);
  });

  it("upstream still exits (stdin EOF) when the proxy is SIGKILLed", async () => {
    const root = tmp();
    const pidFile = join(root, "server.pid");
    const script = join(root, "server.mjs");
    writeFileSync(script, `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
await import(${JSON.stringify(FAKE)});
`);
    const transport = new StdioClientTransport({
      command: process.execPath, args: proxyArgs(root, {}, [script]), env: env(), stderr: "ignore",
    });
    const client = new Client({ name: "iso", version: "0" });
    await client.connect(transport);
    const server = Number(readFileSync(pidFile, "utf8"));
    pids.push(server);
    process.kill(transport.pid!, "SIGKILL");
    expect(await waitGone(server)).toBe(true);
    await client.close();
  });
});
