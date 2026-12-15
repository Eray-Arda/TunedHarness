import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job } from "../src/jobs.js";
import { notifyEventFor, notifyJob } from "../src/notify.js";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const capture = (out: string) => `env > ${q(out + ".tmp")} && mv ${q(out + ".tmp")} ${q(out)}`;

function tempDir(prefix = "harness-notify-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function configRepo(yaml: string, profilesYaml = "profiles: {}\n"): string {
  const repo = tempDir();
  mkdirSync(join(repo, ".harness"), { recursive: true });
  writeFileSync(
    join(repo, ".harness", "config.yaml"),
    `maxParallel: 1\nroles: {}\n${profilesYaml}${yaml}`,
  );
  return repo;
}

function job(over: Partial<Job> = {}): Job {
  return {
    id: "job-1",
    role: "coder",
    profileName: "go-deepseek",
    task: "do the thing",
    baseRef: "abc123",
    branch: "harness/job-1",
    worktree: "/tmp/worktree",
    state: "done",
    createdAt: new Date().toISOString(),
    summary: "all done",
    ...over,
  };
}

function envValue(text: string, name: string): string | undefined {
  const line = text.split("\n").find((l) => l.startsWith(`${name}=`));
  return line?.slice(name.length + 1);
}

async function waitForFile(file: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const text = readFileSync(file, "utf8");
      if (text.length > 0) return text;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${file}`);
}

async function waitUntil(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out waiting for condition");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

describe("notifyEventFor", () => {
  it("maps final job states to events", () => {
    expect(notifyEventFor(job({ state: "done" }))).toBe("done");
    expect(notifyEventFor(job({ state: "failed", error: "helper exited with code 1" }))).toBe("failed");
    expect(notifyEventFor(job({ state: "failed", error: "helper stalled: no output for 15 minutes" }))).toBe("stalled");
    expect(notifyEventFor(job({ state: "failed", error: "not stalled, just failed" }))).toBe("failed");
    expect(notifyEventFor(job({ state: "cancelled" }))).toBeUndefined();
    expect(notifyEventFor(job({ state: "merged" }))).toBeUndefined();
    expect(notifyEventFor(job({ state: "running" }))).toBeUndefined();
    expect(notifyEventFor(job({ state: "queued" }))).toBeUndefined();
  });
});

describe("notifyJob", () => {
  it("runs the command for done with the expected environment and scrubbed credentials", async () => {
    const dummy = tempDir();
    const out = join(dummy, "env.txt");
    const repo = configRepo(
      ["notify:", `  command: ${JSON.stringify(capture(out))}`, ""].join("\n"),
      [
        "profiles:",
        "  gw:",
        "    backend: custom",
        "    model: m",
        "    baseUrl: https://example.com",
        "    tokenEnv: MY_GATEWAY_KEY",
        "",
      ].join("\n"),
    );
    const saved = {
      OPENCODE_API_KEY: process.env.OPENCODE_API_KEY,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
      ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
      MY_GATEWAY_KEY: process.env.MY_GATEWAY_KEY,
    };
    process.env.OPENCODE_API_KEY = "sk-opencode-secret";
    process.env.ANTHROPIC_API_KEY = "sk-anthropic-secret";
    process.env.ANTHROPIC_AUTH_TOKEN = "sk-anthropic-token";
    process.env.ANTHROPIC_BASE_URL = "https://anthropic.example";
    process.env.MY_GATEWAY_KEY = "sk-gateway-secret";
    try {
      const j = job({ summary: "made the change", error: "none" });
      expect(() => notifyJob(repo, j)).not.toThrow();
      const text = await waitForFile(out);
      expect(envValue(text, "HARNESS_EVENT")).toBe("done");
      expect(envValue(text, "HARNESS_JOB_ID")).toBe(j.id);
      expect(envValue(text, "HARNESS_JOB_ROLE")).toBe("coder");
      expect(envValue(text, "HARNESS_JOB_STATE")).toBe("done");
      expect(envValue(text, "HARNESS_JOB_BRANCH")).toBe("harness/job-1");
      expect(envValue(text, "HARNESS_JOB_SUMMARY")).toBe("made the change");
      expect(envValue(text, "HARNESS_JOB_ERROR")).toBe("none");
      expect(envValue(text, "HARNESS_REPO_ROOT")).toBe(repo);
      for (const key of [
        "OPENCODE_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL", "MY_GATEWAY_KEY",
      ]) {
        expect(envValue(text, key), key).toBeUndefined();
      }
      expect(text).not.toContain("sk-opencode-secret");
      expect(text).not.toContain("sk-anthropic-secret");
      expect(text).not.toContain("sk-anthropic-token");
      expect(text).not.toContain("sk-gateway-secret");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("derives failed and stalled events from the job", async () => {
    const dummy = tempDir();
    const outFailed = join(dummy, "failed.txt");
    const outStalled = join(dummy, "stalled.txt");
    const repoFailed = configRepo(`notify:\n  command: ${JSON.stringify(capture(outFailed))}\n`);
    const repoStalled = configRepo(`notify:\n  command: ${JSON.stringify(capture(outStalled))}\n`);
    notifyJob(repoFailed, job({ state: "failed", error: "helper exited with code 2" }));
    notifyJob(repoStalled, job({ state: "failed", error: "helper stalled: no output for 15 minutes" }));
    expect(envValue(await waitForFile(outFailed), "HARNESS_EVENT")).toBe("failed");
    const stalledText = await waitForFile(outStalled);
    expect(envValue(stalledText, "HARNESS_EVENT")).toBe("stalled");
    expect(envValue(stalledText, "HARNESS_JOB_STATE")).toBe("failed");
  });

  it("never notifies cancelled or merged jobs", async () => {
    const dummy = tempDir();
    const out = join(dummy, "env.txt");
    const repo = configRepo(`notify:\n  command: ${JSON.stringify(capture(out))}\n`);
    notifyJob(repo, job({ state: "cancelled" }));
    notifyJob(repo, job({ state: "merged" }));
    await new Promise((r) => setTimeout(r, 400));
    expect(existsSync(out)).toBe(false);
  });

  it("keeps shell metacharacters in summary and error out of the command", async () => {
    const dummy = tempDir();
    const out = join(dummy, "env.txt");
    const marker = join(dummy, "pwned");
    const repo = configRepo(`notify:\n  command: ${JSON.stringify(capture(out))}\n`);
    const evil = `hello\nsecond line $(touch ${marker}) \`touch ${marker}\` ; touch ${marker} && echo 'x'`;
    notifyJob(repo, job({ summary: evil, error: `bad\n${evil}` }));
    const text = await waitForFile(out);
    expect(existsSync(marker)).toBe(false);
    const summary = envValue(text, "HARNESS_JOB_SUMMARY")!;
    expect(summary).toBe(`hello second line $(touch ${marker}) \`touch ${marker}\` ; touch ${marker} && echo 'x'`);
    expect(summary).not.toContain("\n");
    expect(envValue(text, "HARNESS_JOB_ERROR")).not.toContain("\n");
  });

  it("truncates summary and error to 500 characters", async () => {
    const dummy = tempDir();
    const out = join(dummy, "env.txt");
    const repo = configRepo(`notify:\n  command: ${JSON.stringify(capture(out))}\n`);
    notifyJob(repo, job({ summary: "s".repeat(1200), error: "e".repeat(1200), state: "failed" }));
    const text = await waitForFile(out);
    expect(envValue(text, "HARNESS_JOB_SUMMARY")).toHaveLength(500);
    expect(envValue(text, "HARNESS_JOB_ERROR")).toHaveLength(500);
  });

  it("keeps only the first non-empty line of a multiline error", async () => {
    const dummy = tempDir();
    const out = join(dummy, "env.txt");
    const repo = configRepo(`notify:\n  command: ${JSON.stringify(capture(out))}\n`);
    notifyJob(repo, job({
      state: "failed",
      error: "helper stalled: no output for 15 minutes\nresult [x]: some last text\nstderr:\nnoise",
    }));
    const text = await waitForFile(out);
    expect(envValue(text, "HARNESS_EVENT")).toBe("stalled");
    expect(envValue(text, "HARNESS_JOB_ERROR")).toBe("helper stalled: no output for 15 minutes");
  });

  it("skips leading blank lines in the error", async () => {
    const dummy = tempDir();
    const out = join(dummy, "env.txt");
    const repo = configRepo(`notify:\n  command: ${JSON.stringify(capture(out))}\n`);
    notifyJob(repo, job({ state: "failed", error: "\n  \r\n  real error here  \nsecond line" }));
    const text = await waitForFile(out);
    expect(envValue(text, "HARNESS_JOB_ERROR")).toBe("real error here");
  });

  it("honours the on filter", async () => {
    const dummy = tempDir();
    const out = join(dummy, "env.txt");
    const repo = configRepo(`notify:\n  command: ${JSON.stringify(capture(out))}\n  on: [failed]\n`);
    notifyJob(repo, job({ state: "done" }));
    await new Promise((r) => setTimeout(r, 400));
    expect(existsSync(out)).toBe(false);
    notifyJob(repo, job({ state: "failed", error: "boom" }));
    const text = await waitForFile(out);
    expect(envValue(text, "HARNESS_EVENT")).toBe("failed");
  });

  it("kills a hanging command after timeoutSeconds without throwing", async () => {
    const dummy = tempDir();
    const pidFile = join(dummy, "pid.txt");
    const repo = configRepo(
      `notify:\n  command: ${JSON.stringify(`echo $$ > ${q(pidFile)}; sleep 30`)}\n  timeoutSeconds: 0.3\n`,
    );
    expect(() => notifyJob(repo, job())).not.toThrow();
    const text = await waitForFile(pidFile);
    const pid = Number(text.trim());
    expect(pid).toBeGreaterThan(0);
    await waitUntil(() => !alive(pid), 5000);
    expect(alive(pid)).toBe(false);
  });

  it("does not throw when the command does not exist", async () => {
    const repo = configRepo("notify:\n  command: 'definitely-no-such-command-xyz-12345'\n");
    expect(() => notifyJob(repo, job())).not.toThrow();
    await new Promise((r) => setTimeout(r, 200));
  });

  it("is a no-op when notify is not configured", async () => {
    const repo = configRepo("");
    expect(() => notifyJob(repo, job())).not.toThrow();
    expect(() => notifyJob(repo, job({ state: "failed", error: "x" }))).not.toThrow();
  });

  it("does not throw when the config is missing or broken", async () => {
    const repo = tempDir();
    expect(() => notifyJob(repo, job())).not.toThrow();
    mkdirSync(join(repo, ".harness"), { recursive: true });
    writeFileSync(join(repo, ".harness", "config.yaml"), "roles: [not valid");
    expect(() => notifyJob(repo, job())).not.toThrow();
  });
});
