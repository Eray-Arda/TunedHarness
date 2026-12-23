import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { JobManager, readJob } from "../src/jobs.js";
import { createServer } from "../src/mcp.js";
import { listMessages } from "../src/messages.js";
import { removeTree } from "./remove-tree.js";

const ROOT = resolve(import.meta.dirname, "..");
const RUNNER = join(ROOT, "dist", "runner.js");
const FAKE = join(ROOT, "tests", "fixtures", "fake-claude.mjs");

let tmpDirs: string[] = [];
let repos: string[] = [];
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ["FAKE_SIDE_DIR", "HARNESS_HOME", "HARNESS_CLAUDE_BIN", "OPENCODE_API_KEY", "FAKE_MODE"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-message-interrupt-"));
  tmpDirs.push(d);
  const repo = join(d, "repo");
  mkdirSync(repo);
  const r = realpathSync(repo);
  repos.push(r);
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

function jobDir(repo: string, id: string): string {
  return join(repo, ".harness", "jobs", id);
}

function side(jobId: string, f: string): string {
  return join(process.env.FAKE_SIDE_DIR!, jobId, f);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(cond: () => boolean, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(20);
  }
  return cond();
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function connect(repo: string) {
  const server = createServer(repo, { runnerPath: RUNNER, pollMs: 100 });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean; content: { type: string; text: string }[];
  };
  return { isError: res.isError, data: JSON.parse(res.content[0].text) };
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = mkdtempSync(join(tmpdir(), "th-message-interrupt-home-"));
  tmpDirs.push(home);
  process.env.HARNESS_HOME = home;
  process.env.HARNESS_CLAUDE_BIN = FAKE;
  process.env.OPENCODE_API_KEY = "sk-dummy";
  process.env.FAKE_SIDE_DIR = join(home, "side");
  process.env.FAKE_MODE = "ok";
});

afterEach(async () => {
  const pids = new Set<number>();
  for (const repo of repos) {
    const root = join(repo, ".harness", "jobs");
    let names: string[] = [];
    try { names = readdirSync(root); } catch { /* none */ }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      try {
        const j = readJob(join(root, name));
        if (j.pid !== undefined && j.pid !== process.pid) pids.add(j.pid);
        if (j.helperPid !== undefined && j.helperPid !== process.pid) pids.add(j.helperPid);
      } catch { /* ignore */ }
    }
  }
  for (const pid of pids) {
    try { process.kill(-pid, "SIGKILL"); } catch {
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
  }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && [...pids].some(pidAlive)) await sleep(20);
  repos = [];
  while (tmpDirs.length) removeTree(tmpDirs.pop()!);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("interrupt messages", { timeout: 30_000 }, () => {
  it("interrupting a running helper delivers the message and the job ends done", async () => {
    process.env.FAKE_MODE = "interruptible";
    const repo = makeRepo();
    const m = new JobManager(repo, { runnerPath: RUNNER, pollMs: 100 });
    const { jobId } = await m.dispatch({ role: "coder", task: "long task" });
    // Wait until the helper is mid-turn: the runner has handled init and the tool_use event.
    expect(await until(() => m.status(jobId)[0].lastActivity === "tool: Bash")).toBe(true);
    const res = await m.message(jobId, "orchestrator", "redirect", { interrupt: true });
    expect(res).toMatchObject({ ok: true, delivery: "interrupting", state: "running" });
    if (!res.ok) throw new Error("message refused");
    const w = await m.wait([jobId], 20);
    expect(w.jobs[0].state).toBe("done");
    const dir = jobDir(repo, jobId);
    expect(listMessages(dir)[0]).toMatchObject({ state: "delivered", interrupt: true });
    const raw = readFileSync(side(jobId, "stdin.jsonl"), "utf8").trim().split("\n");
    const parsed = raw.map((line) => JSON.parse(line));
    const reqIdx = parsed.findIndex((p) => p?.type === "control_request");
    const msgIdx = parsed.findIndex(
      (p) => p?.type === "user" && typeof p.message?.content === "string"
        && p.message.content.includes(`[harness-message ${res.messageId}]`),
    );
    expect(reqIdx).toBeGreaterThan(-1);
    expect(msgIdx).toBeGreaterThan(reqIdx);
    expect(parsed[reqIdx]).toEqual({
      type: "control_request",
      request_id: `harness-interrupt-${res.messageId}`,
      request: { subtype: "interrupt" },
    });
  });

  it("interrupt on a finished job restarts as usual", async () => {
    process.env.FAKE_MODE = "ok";
    const repo = makeRepo();
    const m = new JobManager(repo, { runnerPath: RUNNER, pollMs: 100 });
    const { jobId } = await m.dispatch({ role: "coder", task: "first task" });
    const first = await m.wait([jobId], 20);
    expect(first.jobs[0].state).toBe("done");
    const res = await m.message(jobId, "orchestrator", "after work", { interrupt: true });
    expect(res).toMatchObject({ ok: true, delivery: "restarted" });
    const second = await m.wait([jobId], 20);
    expect(second.jobs[0].state).toBe("done");
    const msgs = listMessages(jobDir(repo, jobId));
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ text: "after work", interrupt: true, state: "delivered" });
  });

  it("mcp message tool passes interrupt", async () => {
    process.env.FAKE_MODE = "ok";
    const repo = makeRepo();
    const client = await connect(repo);
    const d = await call(client, "dispatch", { role: "coder", task: "make a file" });
    const jobId = d.data.jobId as string;
    await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    const m = await call(client, "message", { jobId, text: "redirect", interrupt: true });
    expect(m.isError).toBeFalsy();
    expect(m.data.ok).toBe(true);
    expect(m.data.messageId).toBeTruthy();
    const w = await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    expect(w.data.jobs[0].state).toBe("done");
    const msgs = listMessages(join(repo, ".harness", "jobs", jobId));
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ from: "orchestrator", text: "redirect", interrupt: true, state: "delivered" });
  });
});
