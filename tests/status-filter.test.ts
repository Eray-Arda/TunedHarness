import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/mcp.js";
import { removeTree } from "./remove-tree.js";

const ROOT = resolve(import.meta.dirname, "..");
const FAKE = join(ROOT, "tests", "fixtures", "fake-claude.mjs");

let tmpDirs: string[] = [];
let repoDirs: string[] = [];
let sideDirs: string[] = [];
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ["FAKE_SIDE_DIR", "HARNESS_HOME", "HARNESS_CLAUDE_BIN", "OPENCODE_API_KEY", "FAKE_MODE", "FAKE_SLEEP_SEC"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-status-filter-"));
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
  repoDirs.push(r);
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

async function doneJob(client: Client, task: string): Promise<string> {
  const d = await call(client, "dispatch", { role: "coder", task });
  const jobId = d.data.jobId as string;
  const w = await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
  expect(w.data.jobs[0].state).toBe("done");
  return jobId;
}

async function cancelledJob(client: Client, task: string): Promise<string> {
  const prevMode = process.env.FAKE_MODE;
  process.env.FAKE_MODE = "sleep";
  process.env.FAKE_SLEEP_SEC = "20";
  try {
    const d = await call(client, "dispatch", { role: "coder", task });
    const jobId = d.data.jobId as string;
    const c = await call(client, "cancel", { jobId });
    expect(c.data.job.state).toBe("cancelled");
    return jobId;
  } finally {
    process.env.FAKE_MODE = prevMode;
  }
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = mkdtempSync(join(tmpdir(), "th-status-home-"));
  tmpDirs.push(home);
  process.env.HARNESS_HOME = home;
  process.env.HARNESS_CLAUDE_BIN = FAKE;
  process.env.OPENCODE_API_KEY = "sk-dummy";
  const side = join(home, "side");
  sideDirs.push(side);
  process.env.FAKE_SIDE_DIR = side;
  process.env.FAKE_MODE = "ok";
});

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Positive integer pid other than this test process; rejects empty/zero/NaN values. */
function validPid(value: unknown): number | undefined {
  const text = typeof value === "string" ? value.trim() : value;
  const pid = typeof text === "number" ? text
    : typeof text === "string" && /^\d+$/.test(text) ? Number(text) : NaN;
  return Number.isInteger(pid) && pid > 0 && pid !== process.pid ? pid : undefined;
}

/** Fixture runner/helper pids recorded under the actual temp repo and side paths. */
function fixturePids(): number[] {
  const pids = new Set<number>();
  const add = (value: unknown) => {
    const pid = validPid(value);
    if (pid !== undefined) pids.add(pid);
  };
  for (const repo of repoDirs) {
    const jobsRoot = join(repo, ".harness", "jobs");
    if (!existsSync(jobsRoot)) continue;
    for (const e of readdirSync(jobsRoot, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      try {
        const job = JSON.parse(readFileSync(join(jobsRoot, e.name, "job.json"), "utf8")) as {
          pid?: unknown; helperPid?: unknown;
        };
        add(job.pid);
        add(job.helperPid);
      } catch { /* ignore */ }
    }
  }
  for (const sideRoot of sideDirs) {
    if (!existsSync(sideRoot)) continue;
    for (const e of readdirSync(sideRoot, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      try {
        add(readFileSync(join(sideRoot, e.name, "helper.pid"), "utf8"));
      } catch { /* ignore */ }
    }
  }
  return [...pids];
}

afterEach(async () => {
  try {
    for (let round = 0; round < 3; round++) {
      const pids = fixturePids().filter(alive);
      if (pids.length === 0) break;
      for (const pid of pids) {
        try { process.kill(-pid, "SIGKILL"); } catch {
          try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
        }
      }
      const deadline = Date.now() + 500;
      while (Date.now() < deadline && fixturePids().some(alive)) {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    while (tmpDirs.length) removeTree(tmpDirs.pop()!);
  } finally {
    repoDirs = [];
    sideDirs = [];
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
});

describe("status filtering", { timeout: 30_000 }, () => {
  it("exposes optional state and limit in the schema and description", async () => {
    const client = await connect(makeRepo());
    const { tools } = await client.listTools();
    const status = tools.find((t) => t.name === "status")!;
    const schema = status.inputSchema as { properties: Record<string, unknown>; required?: string[] };
    expect(schema.properties).toHaveProperty("jobId");
    expect(schema.properties).toHaveProperty("state");
    expect(schema.properties).toHaveProperty("limit");
    expect(schema.required ?? []).not.toContain("state");
    expect(schema.required ?? []).not.toContain("limit");
    expect(status.description).toMatch(/state/);
    expect(status.description).toMatch(/limit/);
    expect(status.description).toMatch(/newest/i);
    expect(status.description).toMatch(/200/);
  });

  it("without state or limit the listing and response are unchanged", async () => {
    const client = await connect(makeRepo());
    const a = await doneJob(client, "first");
    const b = await doneJob(client, "second");
    const s = await call(client, "status");
    expect(s.data.jobs.map((j: { id: string }) => j.id)).toEqual([a, b].sort());
    expect(s.data).not.toHaveProperty("total");
    expect(s.data).not.toHaveProperty("shown");
    expect(s.data.totals.byState.done).toBe(2);
  });

  it("filters by state, reports total/shown, and totals describe only the listed jobs", async () => {
    const client = await connect(makeRepo());
    const cancelled = await cancelledJob(client, "cancel me");
    await doneJob(client, "done one");
    await doneJob(client, "done two");

    const onlyCancelled = await call(client, "status", { state: "cancelled" });
    expect(onlyCancelled.data.jobs.map((j: { id: string }) => j.id)).toEqual([cancelled]);
    expect(onlyCancelled.data.jobs[0].state).toBe("cancelled");
    expect(onlyCancelled.data.total).toBe(3);
    expect(onlyCancelled.data.shown).toBe(1);
    expect(onlyCancelled.data.totals.byState).toEqual({
      queued: 0, running: 0, done: 0, failed: 0, cancelled: 1, merged: 0,
    });

    const onlyDone = await call(client, "status", { state: "done" });
    expect(onlyDone.data.jobs).toHaveLength(2);
    expect(onlyDone.data.jobs.every((j: { state: string }) => j.state === "done")).toBe(true);
    expect(onlyDone.data.total).toBe(3);
    expect(onlyDone.data.shown).toBe(2);
    expect(onlyDone.data.totals.byState.done).toBe(2);
    expect(onlyDone.data.totals.byState.cancelled).toBe(0);

    const none = await call(client, "status", { state: "failed" });
    expect(none.data.jobs).toEqual([]);
    expect(none.data.total).toBe(3);
    expect(none.data.shown).toBe(0);
    expect(none.data.totals.byState).toEqual({
      queued: 0, running: 0, done: 0, failed: 0, cancelled: 0, merged: 0,
    });
  });

  it("limit returns the newest N jobs by createdAt, newest first", async () => {
    const client = await connect(makeRepo());
    const first = await doneJob(client, "first");
    const second = await doneJob(client, "second");
    const third = await doneJob(client, "third");

    const all = await call(client, "status");
    const timestamps = all.data.jobs.map((j: { createdAt: string }) => Date.parse(j.createdAt));
    expect(new Set(timestamps).size).toBe(3);

    const limited = await call(client, "status", { limit: 2 });
    expect(limited.data.jobs.map((j: { id: string }) => j.id)).toEqual([third, second]);
    expect(limited.data.jobs.map((j: { id: string }) => j.id)).not.toContain(first);
    expect(limited.data.total).toBe(3);
    expect(limited.data.shown).toBe(2);
    expect(limited.data.totals.byState.done).toBe(2);

    const one = await call(client, "status", { limit: 1 });
    expect(one.data.jobs.map((j: { id: string }) => j.id)).toEqual([third]);
    expect(one.data.total).toBe(3);
    expect(one.data.shown).toBe(1);

    const moreThanAll = await call(client, "status", { limit: 5 });
    expect(moreThanAll.data.jobs.map((j: { id: string }) => j.id)).toEqual([third, second, first]);
    expect(moreThanAll.data).not.toHaveProperty("total");
    expect(moreThanAll.data).not.toHaveProperty("shown");
  });

  it("combines state and limit", async () => {
    const client = await connect(makeRepo());
    await cancelledJob(client, "cancel me");
    const olderDone = await doneJob(client, "older done");
    const newerDone = await doneJob(client, "newer done");

    const s = await call(client, "status", { state: "done", limit: 1 });
    expect(s.data.jobs.map((j: { id: string }) => j.id)).toEqual([newerDone]);
    expect(s.data.jobs.map((j: { id: string }) => j.id)).not.toContain(olderDone);
    expect(s.data.total).toBe(3);
    expect(s.data.shown).toBe(1);
    expect(s.data.totals.byState.done).toBe(1);
  });

  it("ignores state and limit when jobId is given", async () => {
    const client = await connect(makeRepo());
    const older = await doneJob(client, "older");
    await doneJob(client, "newer");

    const one = await call(client, "status", { jobId: older, state: "cancelled", limit: 1 });
    expect(one.data.jobs.map((j: { id: string }) => j.id)).toEqual([older]);
    expect(one.data).not.toHaveProperty("total");
    expect(one.data).not.toHaveProperty("shown");
    expect(one.data.totals.byState.done).toBe(1);
  });

  it("rejects an invalid state or an out-of-range or non-integer limit", async () => {
    const client = await connect(makeRepo());
    for (const args of [{ state: "bogus" }, { limit: 0 }, { limit: 201 }, { limit: 1.5 }, { limit: -1 }]) {
      const res = (await client.callTool({ name: "status", arguments: args })) as { isError?: boolean };
      expect(res.isError).toBe(true);
    }
  });
});
