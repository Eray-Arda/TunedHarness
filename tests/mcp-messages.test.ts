import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/mcp.js";
import { addMessage } from "../src/messages.js";
import { removeTree } from "./remove-tree.js";

const ROOT = resolve(import.meta.dirname, "..");
const FAKE = join(ROOT, "tests", "fixtures", "fake-claude.mjs");

let tmpDirs: string[] = [];
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ["FAKE_SIDE_DIR", "HARNESS_HOME", "HARNESS_CLAUDE_BIN", "OPENCODE_API_KEY", "FAKE_MODE", "FAKE_SLEEP_SEC"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-mcp-messages-"));
  tmpDirs.push(d);
  const repo = join(d, "my repo");
  mkdirSync(repo);
  const r = realpathSync(repo);
  git(r, "init", "-q", "-b", "main");
  git(r, "config", "user.name", "T");
  git(r, "config", "user.email", "t@example.com");
  git(r, "config", "commit.gpgsign", "false");
  writeFileSync(join(r, ".gitignore"), ".harness/\n");
  mkdirSync(join(r, ".harness"));
  writeFileSync(
    join(r, ".harness", "config.yaml"),
    `roles:\n  coder: { profile: go }\nprofiles:\n  go: { backend: opencode-go, model: m1 }\n`,
  );
  git(r, "add", "-A");
  git(r, "commit", "-q", "-m", "init");
  return r;
}

async function connect(repo: string) {
  const server = createServer(repo, { runnerPath: join(ROOT, "dist", "runner.js"), pollMs: 100 });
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = mkdtempSync(join(tmpdir(), "th-mcp-messages-home-"));
  tmpDirs.push(home);
  process.env.HARNESS_HOME = home;
  process.env.HARNESS_CLAUDE_BIN = FAKE;
  process.env.OPENCODE_API_KEY = "sk-dummy";
  process.env.FAKE_SIDE_DIR = join(home, "side");
  process.env.FAKE_MODE = "ok";
});

afterEach(() => {
  while (tmpDirs.length) removeTree(tmpDirs.pop()!);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("peek and message MCP tools", { timeout: 30_000 }, () => {
  it("peek returns the transcript and a cursor; the cursor returns only new entries", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const d = await call(client, "dispatch", { role: "coder", task: "make a file" });
    const jobId = d.data.jobId as string;
    await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });

    const first = await call(client, "peek", { jobId });
    expect(first.isError).toBeFalsy();
    expect(first.data.jobId).toBe(jobId);
    expect(first.data.state).toBe("done");
    expect(typeof first.data.cursor).toBe("string");
    expect(first.data.text).toContain("working");
    expect(first.data.text).toContain("turn finished");
    expect(first.data.pending).toEqual([]);
    expect(first.data.remaining).toBeUndefined();

    const stream = join(repo, ".harness", "jobs", jobId, "stream.jsonl");
    appendFileSync(stream, JSON.stringify({
      type: "assistant", message: { content: [{ type: "text", text: "later update" }] },
    }) + "\n");
    const second = await call(client, "peek", { jobId, since: first.data.cursor });
    expect(second.isError).toBeFalsy();
    expect(second.data.text).toContain("later update");
    expect(second.data.text).not.toContain("working");
    expect(second.data.cursor).not.toBe(first.data.cursor);
    expect(second.data.remaining).toBe(0);
    expect(second.data.earlier).toBeUndefined();

    const nothingNew = await call(client, "peek", { jobId, since: second.data.cursor });
    expect(nothingNew.isError).toBeFalsy();
    expect(nothingNew.data.text).toBe("");
    expect(nothingNew.data.remaining).toBe(0);
  });

  it("peek rejects a non-numeric or negative since with BAD_ARGS", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const d = await call(client, "dispatch", { role: "coder", task: "make a file" });
    const jobId = d.data.jobId as string;
    await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    for (const since of ["abc", "-1", "1.5", ""]) {
      const r = await call(client, "peek", { jobId, since });
      expect(r.isError).toBe(true);
      expect(r.data.code).toBe("BAD_ARGS");
    }
  });

  it("peek is read-only and leaves a queued job queued", async () => {
    process.env.FAKE_MODE = "sleep";
    process.env.FAKE_SLEEP_SEC = "20";
    const repo = makeRepo();
    const cfg = join(repo, ".harness", "config.yaml");
    writeFileSync(cfg, "maxParallel: 1\n" + readFileSync(cfg, "utf8"));
    const client = await connect(repo);
    const a = await call(client, "dispatch", { role: "coder", task: "a" });
    const b = await call(client, "dispatch", { role: "coder", task: "b" });
    expect(b.data.state).toBe("queued");
    const p = await call(client, "peek", { jobId: b.data.jobId });
    expect(p.isError).toBeFalsy();
    expect(p.data.state).toBe("queued");
    expect(p.data.text).toBe("");
    expect(p.data.pending).toEqual([]);
    expect((await call(client, "status", { jobId: b.data.jobId })).data.jobs[0].state).toBe("queued");
    await call(client, "cancel", { jobId: b.data.jobId });
    await call(client, "cancel", { jobId: a.data.jobId });
    await sleep(300);
  });

  it("message to a running job reports queued and status lists it from orchestrator", async () => {
    process.env.FAKE_MODE = "sleep";
    process.env.FAKE_SLEEP_SEC = "20";
    const repo = makeRepo();
    const client = await connect(repo);
    const d = await call(client, "dispatch", { role: "coder", task: "slow" });
    const jobId = d.data.jobId as string;
    const m = await call(client, "message", { jobId, text: "also check X" });
    expect(m.isError).toBeFalsy();
    expect(m.data.ok).toBe(true);
    expect(m.data.state).toBe("running");
    expect(m.data.delivery).toBe("queued");
    expect(m.data.messageId).toBeTruthy();

    const s = await call(client, "status", { jobId });
    expect(s.data.jobs[0].messages).toHaveLength(1);
    expect(s.data.jobs[0].messages[0]).toMatchObject({ from: "orchestrator", text: "also check X" });
    expect(["queued", "sent"]).toContain(s.data.jobs[0].messages[0].label);
    await call(client, "cancel", { jobId });
    await sleep(300);
  });

  it("message refuses blank and oversized text with a coded error", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const d = await call(client, "dispatch", { role: "coder", task: "make a file" });
    const jobId = d.data.jobId as string;
    await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    for (const text of ["  ", "x".repeat(20_001)]) {
      const r = await call(client, "message", { jobId, text });
      expect(r.isError).toBe(true);
      expect(r.data.code).toBe("BAD_MESSAGE");
    }
    const s = await call(client, "status", { jobId });
    expect(s.data.jobs[0]).not.toHaveProperty("messages");
  });

  it("message to a merged job returns ok:false, reason MERGED", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const d = await call(client, "dispatch", { role: "coder", task: "make a file" });
    const jobId = d.data.jobId as string;
    await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    const merged = await call(client, "merge", { jobId });
    expect(merged.data.ok).toBe(true);

    const m = await call(client, "message", { jobId, text: "ping" });
    expect(m.isError).toBeFalsy();
    expect(m.data.ok).toBe(false);
    expect(m.data.reason).toBe("MERGED");
    expect(m.data.kept).toBe(false);
    const s = await call(client, "status", { jobId });
    expect(s.data.jobs[0]).not.toHaveProperty("messages");
  });

  it("result lists a message the user sent", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const d = await call(client, "dispatch", { role: "coder", task: "make a file" });
    const jobId = d.data.jobId as string;
    await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    const dir = join(repo, ".harness", "jobs", jobId);
    addMessage(dir, "user", "check the edge case");
    const long = "y".repeat(250);
    addMessage(dir, "user", long);

    const r = await call(client, "result", { jobId });
    expect(r.data.job.messages).toHaveLength(2);
    expect(r.data.job.messages[0]).toEqual({ from: "user", label: "not delivered", text: "check the edge case" });
    expect(r.data.job.messages[1].text).toBe("y".repeat(200));

    const s = await call(client, "status", { jobId });
    expect(s.data.jobs[0].messages[0]).toEqual({ from: "user", label: "not delivered", text: "check the edge case" });
  });

  it("peek cuts pending message text to 200 characters", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const d = await call(client, "dispatch", { role: "coder", task: "make a file" });
    const jobId = d.data.jobId as string;
    await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    addMessage(join(repo, ".harness", "jobs", jobId), "user", "z".repeat(250));
    const p = await call(client, "peek", { jobId });
    expect(p.isError).toBeFalsy();
    expect(p.data.pending).toEqual([{ from: "user", text: "z".repeat(200), label: "not delivered" }]);
  });

  it("describes peek cursors, message restarts and merge's UNDELIVERED_MESSAGE", async () => {
    const client = await connect(makeRepo());
    const tools = (await client.listTools()).tools;
    const desc = (n: string) => tools.find((t) => t.name === n)!.description ?? "";
    expect(desc("peek")).toMatch(/since/);
    expect(desc("peek")).toMatch(/only new entries/i);
    expect(desc("peek")).toMatch(/does not start/i);
    expect(desc("message")).toMatch(/restart/i);
    expect(desc("message")).toMatch(/ok:false/);
    expect(desc("message")).toMatch(/tool call|current tool/i);
    expect(desc("merge")).toContain("UNDELIVERED_MESSAGE");
  });
});
