import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readCurrentActivity } from "../src/activity.js";
import { JobManager, readJob } from "../src/jobs.js";
import { compactJob, createServer } from "../src/mcp.js";
import { removeTree } from "./remove-tree.js";

const ROOT = resolve(import.meta.dirname, "..");
const RUNNER = join(ROOT, "dist", "runner.js");

const ENV_KEYS = ["FAKE_SIDE_DIR", "HARNESS_HOME", "HARNESS_CLAUDE_BIN", "OPENCODE_API_KEY"];
const saved: Record<string, string | undefined> = {};
const dirs: string[] = [];
const managers: JobManager[] = [];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function tmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function assistant(blocks: unknown[]): string {
  return JSON.stringify({ type: "assistant", message: { content: blocks } });
}
function tool(name: string, input?: unknown): unknown {
  return { type: "tool_use", name, input };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeRepo(): string {
  const d = tmpDir("th-followup-stale-");
  const repo = join(d, "repo");
  mkdirSync(repo);
  const r = realpathSync(repo);
  git(r, "init", "-q", "-b", "main");
  git(r, "config", "user.name", "T");
  git(r, "config", "user.email", "t@example.com");
  git(r, "config", "commit.gpgsign", "false");
  writeFileSync(join(r, ".gitignore"), ".harness/\n");
  writeFileSync(join(r, "a.txt"), "base\n");
  git(r, "add", "-A");
  git(r, "commit", "-q", "-m", "init");
  mkdirSync(join(r, ".harness"), { recursive: true });
  writeFileSync(
    join(r, ".harness", "config.yaml"),
    `maxParallel: 3
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
`,
  );
  return r;
}

/**
 * A fake helper that emits a different tool action on each run. On its second run it waits for the
 * test to create `<side>/release-2` so the running job can be inspected mid-flight.
 */
function writeFakeHelper(repo: string): string {
  const file = join(dirname(repo), "fake-helper.mjs");
  writeFileSync(
    file,
    `#!/usr/bin/env node\n` +
      `import { execFileSync } from "node:child_process";\n` +
      `import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";\n` +
      `import { basename, join } from "node:path";\n` +
      `const cwd = process.cwd();\n` +
      `const id = basename(cwd);\n` +
      `const side = join(process.env.FAKE_SIDE_DIR, id);\n` +
      `mkdirSync(side, { recursive: true });\n` +
      `const countFile = join(side, "count");\n` +
      `const run = (existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) : 0) + 1;\n` +
      `writeFileSync(countFile, String(run));\n` +
      `const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");\n` +
      `const git = (...a) => execFileSync("git", a, { cwd, stdio: "ignore" });\n` +
      `const waitFile = (f, ms) => new Promise((resolve) => {\n` +
      `  const end = Date.now() + ms;\n` +
      `  const poll = () => (existsSync(f) || Date.now() >= end ? resolve() : setTimeout(poll, 20));\n` +
      `  poll();\n` +
      `});\n` +
      `emit({ type: "system", subtype: "init", permissionMode: "bypassPermissions", session_id: "fake-session-" + id });\n` +
      `emit({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: run === 1 ? "first.ts" : "second.ts" } }] } });\n` +
      `if (run === 2) {\n` +
      `  writeFileSync(join(side, "ready-2"), "1");\n` +
      `  await waitFile(join(side, "release-2"), 10_000);\n` +
      `}\n` +
      `writeFileSync(join(cwd, "out-" + run + ".txt"), "run " + run + "\\n");\n` +
      `git("add", "out-" + run + ".txt");\n` +
      `git("commit", "-q", "-m", "run " + run);\n` +
      `emit({ type: "result", subtype: "success", result: "done run " + run, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } });\n` +
      `process.exit(0);\n`,
  );
  chmodSync(file, 0o755);
  return file;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function until(cond: () => boolean, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(20);
  }
  return cond();
}

async function connect(repo: string): Promise<Client> {
  const server = createServer(repo, { runnerPath: RUNNER, pollMs: 50 });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = tmpDir("th-followup-stale-home-");
  process.env.HARNESS_HOME = home;
  process.env.OPENCODE_API_KEY = "sk-dummy-token-VALUE-12345";
  process.env.FAKE_SIDE_DIR = join(home, "side");
  delete process.env.HARNESS_CLAUDE_BIN;
});

afterEach(async () => {
  const pids = new Set<number>();
  for (const m of managers) {
    try {
      for (const j of m.status()) if (j.pid !== undefined && j.pid !== process.pid) pids.add(j.pid);
    } catch { /* ignore */ }
  }
  managers.length = 0;
  for (const pid of pids) {
    try { process.kill(-pid, "SIGKILL"); } catch {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && [...pids].some(alive)) await sleep(20);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  while (dirs.length) removeTree(dirs.pop()!);
});

describe("readCurrentActivity with stream offset", () => {
  it("ignores actions before the offset, returns [] beyond file size, and keeps old behavior without an offset", () => {
    const dir = tmpDir("th-activity-offset-");
    const file = join(dir, "stream.jsonl");
    const before = [
      assistant([tool("Edit", { file_path: "first.ts" })]),
      assistant([tool("Bash", { command: "old command" })]),
    ].join("\n") + "\n";
    const after = [
      assistant([tool("Read", { file_path: "second.ts" })]),
      assistant([tool("Edit", { file_path: "third.ts" })]),
    ].join("\n") + "\n";
    writeFileSync(file, before + after);
    const offset = Buffer.byteLength(before);
    const size = Buffer.byteLength(before + after);

    expect(readCurrentActivity(dir, offset)).toEqual(["Read second.ts", "Edit third.ts"]);
    expect(readCurrentActivity(dir, size)).toEqual([]);
    expect(readCurrentActivity(dir, size + 100)).toEqual([]);
    expect(readCurrentActivity(dir, 0)).toEqual([
      "Edit first.ts", "Bash old command", "Read second.ts", "Edit third.ts",
    ]);
    expect(readCurrentActivity(dir)).toEqual([
      "Edit first.ts", "Bash old command", "Read second.ts", "Edit third.ts",
    ]);

    // A defensive offset in the middle of a line never parses the straddling partial line.
    const straddle = offset + Math.floor(Buffer.byteLength(after.split("\n")[0]) / 2);
    expect(readCurrentActivity(dir, straddle)).toEqual(["Edit third.ts"]);
  });

  it("returns undefined for a missing stream even with an offset", () => {
    const dir = tmpDir("th-activity-offset-missing-");
    expect(readCurrentActivity(dir, 10)).toBeUndefined();
  });
});

describe("followUp current activity starts at the new run's stream offset", { timeout: 30_000 }, () => {
  it("records streamStartOffset at the second run start and shows only second-run actions", async () => {
    const repo = makeRepo();
    process.env.HARNESS_CLAUDE_BIN = writeFakeHelper(repo);
    const m = new JobManager(repo, { runnerPath: RUNNER, pollMs: 50 });
    managers.push(m);

    const { jobId } = await m.dispatch({ role: "coder", task: "first run" });
    const firstWait = await m.wait([jobId], 20);
    expect(firstWait.timedOut).toBe(false);
    expect(firstWait.jobs[0].state).toBe("done");
    const jobDir = join(repo, ".harness", "jobs", jobId);
    const streamFile = join(jobDir, "stream.jsonl");
    const firstSize = statSync(streamFile).size;
    expect(firstSize).toBeGreaterThan(0);
    expect(readCurrentActivity(jobDir)).toEqual(["Edit first.ts"]);

    const fu = await m.followUp(jobId, "second run");
    expect(fu.jobId).toBe(jobId);
    const side = join(process.env.FAKE_SIDE_DIR!, jobId);
    expect(await until(() => existsSync(join(side, "ready-2")), 10_000)).toBe(true);
    // Wait until the runner has appended the second run's action to the stream.
    expect(await until(() => (readCurrentActivity(jobDir, firstSize) ?? []).includes("Edit second.ts"))).toBe(true);

    const running = readJob(jobDir);
    expect(running.state).toBe("running");
    expect(running.streamStartOffset).toBe(firstSize);
    expect(running.lastActivity).not.toBe("queued for follow-up");
    expect(running.lastActivityAt).toBeDefined();
    expect(statSync(streamFile).size).toBeGreaterThan(firstSize);

    // The MCP view passes streamStartOffset and so reports only the second run's actions.
    const client = await connect(repo);
    const res = (await client.callTool({ name: "status", arguments: { jobId } })) as {
      content: { type: string; text: string }[];
    };
    const status = JSON.parse(res.content[0].text);
    expect(status.jobs[0].currentActivity).toEqual(["Edit second.ts"]);
    expect(status.jobs[0]).not.toHaveProperty("streamStartOffset");

    writeFileSync(join(side, "release-2"), "1");
    const secondWait = await m.wait([jobId], 20);
    expect(secondWait.timedOut).toBe(false);
    const done = readJob(jobDir);
    expect(done.state).toBe("done");
    expect(done.streamStartOffset).toBe(firstSize);
    expect(done.runCount).toBe(2);
    expect(readCurrentActivity(jobDir, done.streamStartOffset)).toEqual(["Edit second.ts"]);
    expect(readCurrentActivity(jobDir)).toEqual(["Edit first.ts", "Edit second.ts"]);

    // streamStartOffset stays out of the compact wire shape.
    expect(compactJob(done)).not.toHaveProperty("streamStartOffset");
    expect(JSON.stringify(compactJob(done))).not.toContain("streamStartOffset");
    // Sanity check that the fixture really exercised the fake helper on both runs.
    expect(readFileSync(join(side, "count"), "utf8")).toBe("2");
  });
});
