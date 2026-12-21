import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runMcpConsole } from "../src/mcp-console-app.js";

const ROOT = resolve(import.meta.dirname, "..");
const FAKE = join(ROOT, "tests", "fixtures", "fake-mcp-server.mjs");
const ENV_KEYS = ["HARNESS_HOME", "FAKE_PROBE_LEAK_SECRET", "FAKE_MCP_FAIL_LIST_ONCE"];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  if (!check()) throw new Error("waitFor timed out");
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

class FakeInput {
  isTTY = true;
  private listeners = new Set<(d: Buffer | string) => void>();
  setRawMode(): void {}
  on(_e: "data", cb: (d: Buffer | string) => void): void {
    this.listeners.add(cb);
  }
  off(_e: "data", cb: (d: Buffer | string) => void): void {
    this.listeners.delete(cb);
  }
  resume(): void {}
  pause(): void {}
  emitData(d: Buffer | string): void {
    for (const cb of [...this.listeners]) cb(d);
  }
}

let dirs: string[] = [];
const saved: Record<string, string | undefined> = {};
let home: string;
let repo: string;
const active: { input: FakeInput; promise: Promise<void> }[] = [];

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  home = mkdtempSync(join(tmpdir(), "th-mcp-console-home-"));
  dirs.push(home);
  process.env.HARNESS_HOME = home;
  const d = mkdtempSync(join(tmpdir(), "th-mcp-console-"));
  dirs.push(d);
  repo = join(d, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "T");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  mkdirSync(join(repo, ".harness"), { recursive: true });
  writeFileSync(join(repo, ".gitignore"), ".harness/\n");
  git(repo, "add", ".gitignore");
  git(repo, "commit", "-q", "-m", "init");
});

afterEach(async () => {
  while (active.length) {
    const app = active.pop()!;
    app.input.emitData("\x03");
    await app.promise.catch(() => undefined);
  }
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function writeConfig(env: string[]): void {
  const quotedArgs = JSON.stringify([FAKE]);
  writeFileSync(
    join(repo, ".harness", "config.yaml"),
    `roles:
  coder: { profile: p }
profiles:
  p: { backend: anthropic, model: m }
helper:
  mcpServers:
    leaky:
      command: ${JSON.stringify(process.execPath)}
      args: ${quotedArgs}
      env: [${env.join(", ")}]
`,
  );
}

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const visible = (s: string): string => s.replace(ANSI_RE, "");

describe("runMcpConsole probe redaction", { timeout: 30_000 }, () => {
  it("renders redacted tool names and descriptions from a successful probe", async () => {
    const secret = "console-s3cr3t-ok";
    process.env.FAKE_PROBE_LEAK_SECRET = secret;
    writeConfig(["FAKE_PROBE_LEAK_SECRET"]);

    const input = new FakeInput();
    const chunks: string[] = [];
    const output = {
      isTTY: true,
      columns: 120,
      rows: 30,
      write(s: string) {
        chunks.push(s);
        return true;
      },
      on() {},
      off() {},
    };
    const promise = runMcpConsole({
      repoRoot: repo,
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
    });
    active.push({ input, promise });
    input.emitData("t");
    const all = () => visible(chunks.join(""));
    await waitFor(() => all().includes("leaky ok in"));
    input.emitData("\x03");
    await promise;
    active.pop();

    const text = all();
    expect(text).toContain("leaky ok in");
    expect(text).toContain("leak-[redacted]");
    expect(text).toContain("Leaks [redacted]");
    expect(text).not.toContain(secret);
  });

  it("renders redacted failure messages and stderr from a failing probe", async () => {
    const secret = "console-s3cr3t-fail";
    process.env.FAKE_PROBE_LEAK_SECRET = secret;
    const markerDir = mkdtempSync(join(tmpdir(), "th-mcp-console-marker-"));
    dirs.push(markerDir);
    process.env.FAKE_MCP_FAIL_LIST_ONCE = join(markerDir, "fail-once");
    writeConfig(["FAKE_PROBE_LEAK_SECRET", "FAKE_MCP_FAIL_LIST_ONCE"]);

    const input = new FakeInput();
    const chunks: string[] = [];
    const output = {
      isTTY: true,
      columns: 120,
      rows: 30,
      write(s: string) {
        chunks.push(s);
        return true;
      },
      on() {},
      off() {},
    };
    const promise = runMcpConsole({
      repoRoot: repo,
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
    });
    active.push({ input, promise });
    input.emitData("t");
    const all = () => visible(chunks.join(""));
    await waitFor(() => all().includes("failed at listTools"));
    input.emitData("\x03");
    await promise;
    active.pop();

    const text = all();
    expect(text).toContain("failed at listTools");
    expect(text).toContain("injected tools/list failure");
    expect(text).toContain("fake-mcp-server: secret=[redacted]");
    expect(text).not.toContain(secret);
  });
});
