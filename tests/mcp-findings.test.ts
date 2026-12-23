import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/mcp.js";
import { stripFindingsBlock } from "../src/findings.js";
import { removeTree } from "./remove-tree.js";

const ROOT = resolve(import.meta.dirname, "..");
const FAKE = join(ROOT, "tests", "fixtures", "fake-claude.mjs");

let tmpDirs: string[] = [];
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "FAKE_SIDE_DIR", "HARNESS_HOME", "HARNESS_CLAUDE_BIN", "OPENCODE_API_KEY",
  "FAKE_MODE", "FAKE_SLEEP_SEC", "FAKE_RESULT_TEXT", "FAKE_STRUCTURED_OUTPUT",
];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-mcp-findings-"));
  tmpDirs.push(d);
  const repo = join(d, "my repo");
  mkdirSync(repo);
  const r = realpathSync(repo);
  git(r, "init", "-q", "-b", "main");
  git(r, "config", "user.name", "T");
  git(r, "config", "user.email", "t@example.com");
  git(r, "config", "commit.gpgsign", "false");
  writeFileSync(join(r, ".gitignore"), ".harness/\n");
  writeFileSync(join(r, "README.md"), "demo\n");
  mkdirSync(join(r, ".harness"));
  writeFileSync(
    join(r, ".harness", "config.yaml"),
    `maxParallel: 3
roles:
  coder: { profile: go }
  reviewer: { profile: go, readOnly: true }
profiles:
  go: { backend: opencode-go, model: m1 }
`,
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

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = mkdtempSync(join(tmpdir(), "th-mcp-findings-home-"));
  tmpDirs.push(home);
  process.env.HARNESS_HOME = home;
  process.env.HARNESS_CLAUDE_BIN = FAKE;
  process.env.OPENCODE_API_KEY = "sk-dummy";
  process.env.FAKE_SIDE_DIR = join(home, "side");
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_SLEEP_SEC = "20";
  delete process.env.FAKE_RESULT_TEXT;
  delete process.env.FAKE_STRUCTURED_OUTPUT;
});

afterEach(() => {
  while (tmpDirs.length) removeTree(tmpDirs.pop()!);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

describe("result tool output", { timeout: 30_000 }, () => {
  it("removes the duplicated findings block from summary and previews the task", async () => {
    process.env.FAKE_MODE = "findings";
    const repo = makeRepo();
    const client = await connect(repo);
    const task = "review the repo " + "x".repeat(200);
    const d = await call(client, "dispatch", { role: "reviewer", task });
    expect(d.isError).toBeFalsy();
    const jobId = d.data.jobId as string;
    const w = await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    expect(w.data.jobs[0].state).toBe("done");

    const r = await call(client, "result", { jobId });
    expect(r.data.findings).toEqual({
      verdict: "One issue worth fixing before merge.",
      items: [{
        severity: "high",
        title: "Missing edge-case test",
        file: "src/a.ts",
        line: 12,
        detail: "The error path is untested.",
        suggestion: "Add a test.",
      }],
    });
    expect(r.data.findingsError).toBeUndefined();
    expect(r.data.job.summary).toBe("Reviewed the requested files.");
    expect(r.data.job.summary).not.toContain("```json");
    expect(r.data.job.task).toBe(task.slice(0, 80));
    expect(r.data.job.task).toHaveLength(80);

    const stored = JSON.parse(
      readFileSync(join(repo, ".harness", "jobs", jobId, "job.json"), "utf8"),
    ) as { task: string; summary: string };
    expect(stored.task).toBe(task);
    expect(stored.summary).toContain("```json");
    expect(stored.summary).toContain("Reviewed the requested files.");
  });

  it("leaves the summary untouched when findings parsing failed", async () => {
    process.env.FAKE_MODE = "findings";
    process.env.FAKE_RESULT_TEXT = "Prose before\n```json\n{not json}\n```";
    const repo = makeRepo();
    const client = await connect(repo);
    const d = await call(client, "dispatch", { role: "reviewer", task: "review" });
    const jobId = d.data.jobId as string;
    const w = await call(client, "wait", { jobIds: [jobId], timeoutSec: 20 });
    expect(w.data.jobs[0].state).toBe("done");

    const r = await call(client, "result", { jobId });
    expect(r.data.findings).toBeUndefined();
    expect(r.data.findingsError).toBeTruthy();
    expect(r.data.job.summary).toBe(process.env.FAKE_RESULT_TEXT);
    expect(r.data.job.task).toBe("review");
  });
});

describe("stripFindingsBlock", () => {
  it("removes the last findings block and keeps other prose and blocks", () => {
    const first = "```json\n" + JSON.stringify({ verdict: "first", findings: [] }) + "\n```";
    const second = "```json\n" + JSON.stringify({
      verdict: "second",
      findings: [{ title: "t", detail: "d" }],
    }) + "\n```";
    const text = `Intro\n\n${first}\n\nMiddle\n\n${second}\n\nOutro`;
    expect(stripFindingsBlock(text)).toBe(`Intro\n\n${first}\n\nMiddle\nOutro`);
  });

  it("handles a block at the end and CRLF line endings", () => {
    const payload = JSON.stringify({ verdict: "ok", findings: [] });
    expect(stripFindingsBlock("Prose\n\n```json\n" + payload + "\n```\n")).toBe("Prose");
    expect(stripFindingsBlock("Prose\r\n```json\r\n" + payload + "\r\n```\r\n")).toBe("Prose");
  });

  it("returns the text unchanged when there is no findings block", () => {
    const invalid = "Summary\n```json\n{not json}\n```";
    expect(stripFindingsBlock(invalid)).toBe(invalid);
    const nonPayload = "Summary\n```json\n" + JSON.stringify({ other: 1 }) + "\n```";
    expect(stripFindingsBlock(nonPayload)).toBe(nonPayload);
  });
});
