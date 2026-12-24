import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, shouldRefuse } from "../src/mcp.js";
import { setMode } from "../src/state.js";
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
  const d = mkdtempSync(join(tmpdir(), "th-mcp-"));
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

async function connect(repo: string, codeDir?: string) {
  const server = createServer(repo, { runnerPath: join(ROOT, "dist", "runner.js"), pollMs: 100, codeDir });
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
  const home = mkdtempSync(join(tmpdir(), "th-home-"));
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
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

describe("mcp server", { timeout: 30_000 }, () => {
  it("lists exactly the 17 tools, no set_mode, with orchestrator guidance", async () => {
    const client = await connect(makeRepo());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "cancel", "diff", "dispatch", "followUp", "get_mode",
        "mcpAdd", "mcpList", "mcpRemove", "mcpRoles", "mcpTest",
        "merge", "message", "peek", "result", "revert", "status", "wait",
      ],
    );
    const desc = (n: string) => tools.find((t) => t.name === n)!.description ?? "";
    expect(desc("dispatch")).toMatch(/immediately/i);
    expect(desc("dispatch")).toMatch(/worktree/i);
    expect(desc("dispatch")).toMatch(/wait/);
    expect(desc("followUp")).toMatch(/resume/i);
    expect(desc("result")).toMatch(/read/i);
    expect(desc("merge")).toMatch(/refus/i);
    for (const n of ["dispatch", "result", "merge"]) expect(desc(n)).toContain("`diff`");
    expect(desc("merge")).toMatch(/dryRun/);
    expect(desc("merge")).toMatch(/verify\.timeoutMinutes/);
    expect(desc("merge")).toMatch(/revert/);
    expect(desc("revert")).toMatch(/new commit/i);
    expect(desc("revert")).toMatch(/baseRef/);
    expect(desc("diff")).toMatch(/maxChars/);
    expect(desc("diff")).toMatch(/inheritedFrom/);
    expect(desc("result")).toMatch(/overlaps/);
    expect(desc("result")).toMatch(/inheritedCommits/);
    expect(desc("dispatch")).toMatch(/own work/);
    expect(desc("merge")).toMatch(/its own job/);
    expect(desc("get_mode")).toMatch(/user/i);
    expect(desc("wait")).toMatch(/lastActivityAt/);
    expect(desc("merge")).toMatch(/VERIFY_FAILED/);
    expect(desc("merge")).toMatch(/nothing was merged|merged nothing/i);
    expect(desc("result")).toMatch(/against/);
    expect(desc("result")).toMatch(/stale/);
    expect(desc("dispatch")).toMatch(/queuePosition/);
    expect(desc("dispatch")).toMatch(/blockedBy/);
    expect(desc("dispatch")).toMatch(/goal/);
    expect(desc("dispatch")).toMatch(/harness watch/);
    const dispatch = tools.find((t) => t.name === "dispatch")!;
    expect((dispatch.inputSchema as { properties: Record<string, unknown> }).properties).toHaveProperty("goal");
  });

  it("status/wait/cancel include lastActivityAt for a job with output", async () => {
    const client = await connect(makeRepo());
    const d = await call(client, "dispatch", { role: "coder", task: "make a file" });
    const jobId = d.data.jobId as string;
    const w = await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    expect(w.data.jobs[0].lastActivityAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const s = await call(client, "status", { jobId });
    expect(s.data.jobs[0].lastActivityAt).toBe(w.data.jobs[0].lastActivityAt);
    const c = await call(client, "cancel", { jobId });
    expect(c.data.job.lastActivityAt).toBe(w.data.jobs[0].lastActivityAt);
  });

  it("says so when the harness was rebuilt after the server started", async () => {
    const code = mkdtempSync(join(tmpdir(), "th-code-"));
    tmpDirs.push(code);
    writeFileSync(join(code, "jobs.js"), "v1");
    const client = await connect(makeRepo(), code);
    writeFileSync(join(code, "jobs.js"), "v1"); // rewritten by a rebuild, same content
    expect((await call(client, "get_mode")).data.stale).toBeUndefined();
    writeFileSync(join(code, "jobs.js"), "v2");
    expect((await call(client, "get_mode")).data.stale).toContain("/mcp");
  });

  it("dispatch + wait + result + merge through the client; every response has mode", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const d = await call(client, "dispatch", { role: "coder", task: "make a file" });
    expect(d.isError).toBeFalsy();
    expect(d.data.mode).toBe("supervised");
    const jobId = d.data.jobId as string;
    expect(jobId).toBeTruthy();

    const s = await call(client, "status", { jobId });
    expect(s.data.mode).toBe("supervised");
    expect(s.data.jobs).toHaveLength(1);

    const w = await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    expect(w.data.mode).toBe("supervised");
    expect(w.data.timedOut).toBe(false);
    expect(w.data.jobs[0].state).toBe("done");

    const r = await call(client, "result", { jobId });
    expect(r.data.mode).toBe("supervised");
    expect(r.data.diffStat).toMatch(/out-/);
    expect(r.data.job.summary).toBeTruthy();

    const m = await call(client, "merge", { jobId });
    expect(m.isError).toBeFalsy();
    expect(m.data.ok).toBe(true);
    expect(m.data.commit).toBeTruthy();
    expect(m.data.mode).toBe("supervised");
    expect(existsSync(join(repo, "out-1.txt"))).toBe(true);

    const all = await call(client, "status");
    expect(all.data.jobs[0].state).toBe("merged");
  });

  it("unknown role -> isError with UNKNOWN_ROLE and no stack", async () => {
    const client = await connect(makeRepo());
    const d = await call(client, "dispatch", { role: "nope", task: "x" });
    expect(d.isError).toBe(true);
    expect(d.data.code).toBe("UNKNOWN_ROLE");
    expect(d.data.message).toContain("nope");
    expect(d.data.mode).toBe("supervised");
    expect(JSON.stringify(d.data)).not.toMatch(/\bat .*\.(ts|js)/);
  });

  it("refused merge is a normal result, not isError", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const m = await call(client, "merge", { jobId: "x" });
    expect(m.isError).toBe(true); // NO_SUCH_JOB is thrown
    expect(m.data.code).toBe("NO_SUCH_JOB");

    const d = await call(client, "dispatch", { role: "coder", task: "t" });
    await call(client, "wait", { jobIds: [d.data.jobId], timeoutSec: 20 });
    writeFileSync(join(repo, "shared-dirty.txt"), "x\n");
    git(repo, "add", "shared-dirty.txt");
    const r = await call(client, "merge", { jobId: d.data.jobId });
    expect(r.isError).toBeFalsy();
    expect(r.data.ok).toBe(false);
    expect(r.data.reason).toBe("DIRTY");
  });

  it("mode reflects state and get_mode reports it", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    expect((await call(client, "get_mode")).data).toEqual({ mode: "supervised" });
    setMode(repo, "autonomous");
    expect((await call(client, "get_mode")).data).toEqual({ mode: "autonomous" });
    expect((await call(client, "status")).data.mode).toBe("autonomous");
  });

  it("timeoutSec 601 is rejected; 0 is rejected", async () => {
    const client = await connect(makeRepo());
    for (const t of [601, 0]) {
      const res = (await client.callTool({ name: "wait", arguments: { jobIds: ["x"], timeoutSec: t } })) as { isError?: boolean };
      expect(res.isError).toBe(true);
    }
  });

  it("cancel returns the job", async () => {
    process.env.FAKE_MODE = "sleep";
    process.env.FAKE_SLEEP_SEC = "20";
    const client = await connect(makeRepo());
    const d = await call(client, "dispatch", { role: "coder", task: "slow" });
    const c = await call(client, "cancel", { jobId: d.data.jobId });
    expect(c.data.job.state).toBe("cancelled");
    expect(c.data.mode).toBe("supervised");
  });

  it("status and wait return compact jobs; result returns the full job with a task preview", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const task = "x".repeat(200);
    const d = await call(client, "dispatch", { role: "coder", task });
    const w = await call(client, "wait", { jobIds: [d.data.jobId], timeoutSec: 20 });
    const allowed = [
      "id", "role", "state", "branch", "createdAt", "endedAt", "lastActivity", "lastActivityAt", "error", "task",
      "dependsOn", "blockedBy", "queuePosition", "reverted",
    ];
    const checkCompact = (j: Record<string, unknown>) => {
      expect(Object.keys(j).every((k) => allowed.includes(k))).toBe(true);
      expect(j.task).toBe(task.slice(0, 80));
      expect(j).not.toHaveProperty("summary");
      expect(j).not.toHaveProperty("worktree");
    };
    checkCompact(w.data.jobs[0]);
    expect(w.data.jobs[0]).not.toHaveProperty("goal");
    const s = await call(client, "status", { jobId: d.data.jobId });
    checkCompact(s.data.jobs[0]);
    expect(s.data.jobs[0]).not.toHaveProperty("goal");

    const r = await call(client, "result", { jobId: d.data.jobId });
    expect(r.data.job.task).toBe(task.slice(0, 80));
    expect(r.data.job.summary).toBeTruthy();
    expect(r.data.commits.length).toBeGreaterThan(0);
  });

  it("dispatch accepts goal; status, wait and result include it next to task", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const task = "y".repeat(200);
    const d = await call(client, "dispatch", { role: "coder", task, goal: "  keep the build green  " });
    const jobId = d.data.jobId as string;
    const s = await call(client, "status", { jobId });
    expect(s.data.jobs[0].goal).toBe("keep the build green");
    expect(s.data.jobs[0].task).toBe(task.slice(0, 80));
    const w = await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    expect(w.data.jobs[0].goal).toBe("keep the build green");
    const r = await call(client, "result", { jobId });
    expect(r.data.job.goal).toBe("keep the build green");
    expect(r.data.job.task).toBe(task.slice(0, 80));
  });

  it("result and diff show a dependent's own work; result names the model", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const a = (await call(client, "dispatch", { role: "coder", task: "a" })).data.jobId as string;
    const b = (await call(client, "dispatch", { role: "coder", task: "b", dependsOn: [a] })).data.jobId as string;
    await call(client, "wait", { jobIds: [b], timeoutSec: 25 });
    const r = await call(client, "result", { jobId: b });
    expect(r.data.job.model).toBeTruthy();
    expect(r.data.commits).toHaveLength(1);
    expect(r.data.inheritedCommits).toHaveLength(1);
    const d = await call(client, "diff", { jobId: b });
    expect(d.data.inheritedFrom).toEqual([a]);
    expect(d.data.baseRef).toBe(r.data.job.ownBase);
    expect(d.data.patch).toContain("out-2.txt");
    expect(d.data.patch).not.toContain("out-1.txt");
    const s = await call(client, "status", { jobId: b });
    expect(s.data.jobs[0]).not.toHaveProperty("model");
    expect(s.data.jobs[0]).not.toHaveProperty("ownBase");
  });

  it("followUp tool resumes a done job and returns the job's new state", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const d = await call(client, "dispatch", { role: "coder", task: "first" });
    const jobId = d.data.jobId as string;
    await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    const f = await call(client, "followUp", { jobId, task: "second" });
    expect(f.isError).toBeFalsy();
    expect(f.data.jobId).toBe(jobId);
    expect(["queued", "running"]).toContain(f.data.state);
    const w = await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    expect(w.data.jobs[0].state).toBe("done");
    const r = await call(client, "result", { jobId });
    expect(r.data.job.task).toBe("second");
    expect(r.data.job.runCount).toBe(2);
    expect(r.data.commits.length).toBeGreaterThanOrEqual(2);
  });

  it("dispatch stores the effective effort on the job and passes --effort; default is high", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const d = await call(client, "dispatch", { role: "coder", task: "make a file" });
    const jobId = d.data.jobId as string;
    const w = await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    expect(w.data.jobs[0].state).toBe("done");
    const job = JSON.parse(readFileSync(join(repo, ".harness", "jobs", jobId, "job.json"), "utf8"));
    expect(job.effort).toBe("high");
    const argv = JSON.parse(readFileSync(join(process.env.FAKE_SIDE_DIR!, jobId, "argv.json"), "utf8"));
    expect(argv[argv.indexOf("--effort") + 1]).toBe("high");
    const bad = (await client.callTool({
      name: "dispatch", arguments: { role: "coder", task: "x", effort: "low" },
    })) as { isError?: boolean };
    expect(bad.isError).toBe(true);
  });

  it("dispatch effort precedence: tool effort over role effort over profile effort over high", async () => {
    const repo = makeRepo();
    writeFileSync(
      join(repo, ".harness", "config.yaml"),
      "roles:\n  coder: { profile: go, effort: high }\nprofiles:\n  go: { backend: opencode-go, model: m1, effort: max }\n",
    );
    const client = await connect(repo);
    const d1 = await call(client, "dispatch", { role: "coder", task: "a" });
    const d2 = await call(client, "dispatch", { role: "coder", task: "b", effort: "max" });
    for (const [d, expected] of [[d1, "high"], [d2, "max"]] as const) {
      const jobId = d.data.jobId as string;
      const w = await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
      expect(w.data.jobs[0].state).toBe("done");
      const job = JSON.parse(readFileSync(join(repo, ".harness", "jobs", jobId, "job.json"), "utf8"));
      expect(job.effort).toBe(expected);
      const argv = JSON.parse(readFileSync(join(process.env.FAKE_SIDE_DIR!, jobId, "argv.json"), "utf8"));
      expect(argv[argv.indexOf("--effort") + 1]).toBe(expected);
    }
  });

  it("followUp keeps the job's effort when omitted and replaces it when given", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const d = await call(client, "dispatch", { role: "coder", task: "first", effort: "max" });
    const jobId = d.data.jobId as string;
    await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    const jobFile = join(repo, ".harness", "jobs", jobId, "job.json");
    const argvFile = join(process.env.FAKE_SIDE_DIR!, jobId, "argv.json");
    const readEffort = () => JSON.parse(readFileSync(jobFile, "utf8")).effort;
    const argEffort = () => {
      const argv = JSON.parse(readFileSync(argvFile, "utf8"));
      return argv[argv.indexOf("--effort") + 1];
    };
    expect(readEffort()).toBe("max");

    // Omitted => keeps the recorded effort.
    await call(client, "followUp", { jobId, task: "second" });
    await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    expect(readEffort()).toBe("max");
    expect(argEffort()).toBe("max");

    // Given => replaces it for this and later runs.
    await call(client, "followUp", { jobId, task: "third", effort: "high" });
    await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    expect(readEffort()).toBe("high");
    expect(argEffort()).toBe("high");

    await call(client, "followUp", { jobId, task: "fourth" });
    await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    expect(readEffort()).toBe("high");
    expect(argEffort()).toBe("high");

    const bad = (await client.callTool({
      name: "followUp", arguments: { jobId, task: "x", effort: "medium" },
    })) as { isError?: boolean };
    expect(bad.isError).toBe(true);
  });

  it("cancel returns a compact job", async () => {
    process.env.FAKE_MODE = "sleep";
    process.env.FAKE_SLEEP_SEC = "20";
    const client = await connect(makeRepo());
    const task = "y".repeat(120);
    const d = await call(client, "dispatch", { role: "coder", task });
    const c = await call(client, "cancel", { jobId: d.data.jobId });
    expect(c.data.job.state).toBe("cancelled");
    expect(c.data.job.task).toBe(task.slice(0, 80));
    expect(c.data.job).not.toHaveProperty("summary");
    expect(c.data.job).not.toHaveProperty("worktree");
  });
});

describe("landing tools", { timeout: 30_000 }, () => {
  async function doneJob(client: Client): Promise<string> {
    const d = await call(client, "dispatch", { role: "coder", task: "make a file" });
    await call(client, "wait", { jobIds: [d.data.jobId], timeoutSec: 20 });
    return d.data.jobId as string;
  }

  it("diff returns the files, patch and truncation info, and works after merge", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const jobId = await doneJob(client);
    const d = await call(client, "diff", { jobId });
    expect(d.isError).toBeFalsy();
    expect(d.data).toMatchObject({ jobId, branch: `harness/${jobId}`, truncated: false, files: ["A\tout-1.txt"] });
    expect(d.data.baseRef).toMatch(/^[0-9a-f]{40}$/);
    expect(d.data.patch).toContain("+output of " + jobId);
    expect(d.data.mode).toBe("supervised");

    const cut = await call(client, "diff", { jobId, maxChars: 25 });
    expect(cut.data.patch).toHaveLength(25);
    expect(cut.data.truncated).toBe(true);
    expect(cut.data.totalChars).toBe(d.data.totalChars);
    const other = await call(client, "diff", { jobId, path: "nothing-here.txt" });
    expect(other.data).toMatchObject({ files: [], patch: "", truncated: false });

    await call(client, "merge", { jobId });
    expect((await call(client, "diff", { jobId })).data.patch).toBe(d.data.patch);
    const missing = await call(client, "diff", { jobId: "nope" });
    expect(missing.isError).toBe(true);
    expect(missing.data.code).toBe("NO_SUCH_JOB");
  });

  it("result carries diffCommand and mergeCheck; merge dryRun does not merge", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const jobId = await doneJob(client);
    const r = await call(client, "result", { jobId });
    expect(r.data.diffCommand).toBe(`git diff ${r.data.job.baseRef}...harness/${jobId}`);
    expect(r.data.mergeCheck).toEqual({ clean: true, conflicts: [], against: git(repo, "rev-parse", "HEAD").trim().slice(0, 12) });
    const head = git(repo, "rev-parse", "HEAD");
    const dry = await call(client, "merge", { jobId, dryRun: true });
    expect(dry.data).toMatchObject({ ok: true, dryRun: true, clean: true, conflicts: [] });
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect((await call(client, "status", { jobId })).data.jobs[0].state).toBe("done");
  });

  it("revert undoes a merge as a new commit and refuses a second time", async () => {
    const repo = makeRepo();
    const client = await connect(repo);
    const jobId = await doneJob(client);
    const premerge = await call(client, "revert", { jobId });
    expect(premerge.isError).toBeFalsy();
    expect(premerge.data).toMatchObject({ ok: false, reason: "NOT_MERGED" });
    await call(client, "merge", { jobId });
    expect(existsSync(join(repo, "out-1.txt"))).toBe(true);
    const rv = await call(client, "revert", { jobId });
    expect(rv.data.ok).toBe(true);
    expect(rv.data.commit).toBe(git(repo, "rev-parse", "HEAD").trim());
    expect(existsSync(join(repo, "out-1.txt"))).toBe(false);
    expect((await call(client, "revert", { jobId })).data).toMatchObject({ ok: false, reason: "ALREADY_REVERTED" });
    const st = await call(client, "status", { jobId });
    expect(st.data.jobs[0]).toMatchObject({ state: "merged", reverted: true });
  });

  it("merge and result descriptions say clean is not a test result and describe the preflight and flags", async () => {
    const client = await connect(makeRepo());
    const tools = (await client.listTools()).tools;
    const desc = (n: string) => tools.find((t) => t.name === n)!.description ?? "";
    expect(desc("merge")).toMatch(/verify/);
    expect(desc("merge")).toMatch(/verified/);
    expect(desc("merge")).toMatch(/not.*(tests|test)/i);
    expect(desc("result")).toMatch(/textual|text/i);
  });

  it("status returns totals over the listed jobs", async () => {
    const client = await connect(makeRepo());
    const jobId = await doneJob(client);
    const s = await call(client, "status");
    expect(s.data.totals).toEqual({
      byState: { queued: 0, running: 0, done: 1, failed: 0, cancelled: 0, merged: 0 },
      tokens: { input: 100, output: 20, cacheRead: 7 },
      costUsd: 0.0123,
    });
    expect((await call(client, "status", { jobId })).data.totals.byState.done).toBe(1);
  });

  it("status omits costUsd when no cost is known", async () => {
    process.env.FAKE_MODE = "unknown-cost";
    const client = await connect(makeRepo());
    await doneJob(client);
    const s = await call(client, "status");
    expect(s.data.totals.tokens).toEqual({ input: 100, output: 20, cacheRead: 7 });
    expect(s.data.totals).not.toHaveProperty("costUsd");
  });

  it("dispatch returns queuePosition for a queued job and blockedBy for a blocked one", async () => {
    process.env.FAKE_MODE = "sleep";
    process.env.FAKE_SLEEP_SEC = "20";
    const repo = makeRepo();
    const cfg = join(repo, ".harness", "config.yaml");
    writeFileSync(cfg, "maxParallel: 1\n" + readFileSync(cfg, "utf8"));
    const client = await connect(repo);
    const a = (await call(client, "dispatch", { role: "coder", task: "a" })).data;
    expect(a.state).toBe("running");
    expect(a).not.toHaveProperty("queuePosition");
    expect(a).not.toHaveProperty("blockedBy");
    const b = (await call(client, "dispatch", { role: "coder", task: "b" })).data;
    expect(b).toMatchObject({ state: "queued", queuePosition: 1 });
    const d = (await call(client, "dispatch", { role: "coder", task: "d", dependsOn: [a.jobId] })).data;
    expect(d).toMatchObject({ state: "queued", blockedBy: [a.jobId] });
    expect(d).not.toHaveProperty("queuePosition");
    // Stop the runner before teardown removes the repo under it.
    for (const j of [d, b, a]) await call(client, "cancel", { jobId: j.jobId });
    await new Promise((r) => setTimeout(r, 300));
  });

  it("status numbers queued jobs by queuePosition", async () => {
    process.env.FAKE_MODE = "sleep";
    process.env.FAKE_SLEEP_SEC = "20";
    const repo = makeRepo();
    const cfg = join(repo, ".harness", "config.yaml");
    writeFileSync(cfg, "maxParallel: 1\n" + readFileSync(cfg, "utf8"));
    const client = await connect(repo);
    const ids: string[] = [];
    for (const t of ["a", "b", "c"]) ids.push((await call(client, "dispatch", { role: "coder", task: t })).data.jobId);
    const s = await call(client, "status");
    const byId = Object.fromEntries(s.data.jobs.map((j: { id: string }) => [j.id, j]));
    expect(byId[ids[0]].state).toBe("running");
    expect(byId[ids[0]]).not.toHaveProperty("queuePosition");
    // Queued jobs start in job-id order, which is random within one second.
    const [first, second] = [ids[1], ids[2]].sort();
    expect(byId[first].queuePosition).toBe(1);
    expect(byId[second].queuePosition).toBe(2);
    expect(s.data.totals.byState).toMatchObject({ running: 1, queued: 2 });
    const one = await call(client, "status", { jobId: second });
    expect(one.data.jobs[0].queuePosition).toBe(2);
    const w = await call(client, "wait", { jobIds: [second], timeoutSec: 1 });
    expect(w.data.jobs[0].queuePosition).toBe(2);
  });
});

describe("recursion guard", () => {
  it("shouldRefuse is true only when HARNESS_WORKTREE is set and non-empty", () => {
    expect(shouldRefuse({ HARNESS_WORKTREE: "/x" })).toBe(true);
    expect(shouldRefuse({})).toBe(false);
    expect(shouldRefuse({ HARNESS_WORKTREE: "" })).toBe(false);
  });

  it("the bin exits 0 with a stderr message and serves nothing inside a helper", () => {
    const out = execFileSync(process.execPath, [join(ROOT, "dist", "mcp.js")], {
      cwd: tmpdir(), env: { ...process.env, HARNESS_WORKTREE: "/some/wt" }, encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"], timeout: 10_000,
    });
    expect(out).toBe("");
  });

  it("dist/mcp.js has a shebang and is executable", () => {
    const p = join(ROOT, "dist", "mcp.js");
    expect(execFileSync("head", ["-1", p], { encoding: "utf8" })).toBe("#!/usr/bin/env node\n");
    expect(statSync(p).mode & 0o111).not.toBe(0);
  });
  it("dispatch accepts dependsOn; status shows blockedBy; wait on the dependent alone works", async () => {
    const client = await connect(makeRepo());
    const { tools } = await client.listTools();
    const dispatch = tools.find((t) => t.name === "dispatch")!;
    expect(Object.keys((dispatch.inputSchema as { properties: object }).properties)).toContain("dependsOn");
    expect(dispatch.description).toMatch(/dependsOn/);
    expect(dispatch.description).toMatch(/sequential/i);
    expect(tools.find((t) => t.name === "merge")!.description).toMatch(/dependenc/i);

    const a = (await call(client, "dispatch", { role: "coder", task: "a" })).data.jobId as string;
    const b = await call(client, "dispatch", { role: "coder", task: "b", dependsOn: [a] });
    expect(b.isError).toBeFalsy();
    const bId = b.data.jobId as string;
    const s = await call(client, "status", { jobId: bId });
    expect(s.data.jobs[0].dependsOn).toEqual([a]);
    expect(["queued", "running", "done"]).toContain(s.data.jobs[0].state);
    if (s.data.jobs[0].state === "queued") expect(s.data.jobs[0].blockedBy).toEqual([a]);

    const w = await call(client, "wait", { jobIds: [bId], timeoutSec: 30 });
    expect(w.data.timedOut).toBe(false);
    expect(w.data.jobs[0].state).toBe("done");
    expect(w.data.jobs[0].blockedBy).toBeUndefined();
  });

  it("dispatch rejects bad dependencies with a code and more than 5", async () => {
    const client = await connect(makeRepo());
    const bad = await call(client, "dispatch", { role: "coder", task: "b", dependsOn: ["nope"] });
    expect(bad.isError).toBe(true);
    expect(bad.data.code).toBe("NO_SUCH_JOB");
    const many = (await client.callTool({
      name: "dispatch",
      arguments: { role: "coder", task: "b", dependsOn: ["1", "2", "3", "4", "5", "6"] },
    })) as { isError?: boolean };
    expect(many.isError).toBe(true);
  });
});
