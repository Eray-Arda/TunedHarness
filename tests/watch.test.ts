import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderFrame, watchCmd, type WatchIO, type WatchInput, type WatchInputStream } from "../src/watch.js";
import { jobsDir, type Job } from "../src/jobs.js";

const BASE = Date.parse("2026-06-01T12:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

function makeJob(id: string, over: Partial<Job> = {}): Job {
  const tail = id.slice(-4);
  return {
    id,
    role: "coder",
    profileName: "p",
    task: `task ${tail}`,
    baseRef: "HEAD",
    branch: `harness/${id}`,
    worktree: `/tmp/wt/${id}`,
    state: "running",
    createdAt: iso(BASE - 120_000),
    startedAt: iso(BASE - 120_000),
    lastActivityAt: iso(BASE - 5_000),
    ...over,
  };
}

function render(jobs: Job[], over: Partial<WatchInput> = {}): string[] {
  return renderFrame({
    jobs,
    activity: new Map<string, string[]>(),
    now: BASE,
    stallMs: 15 * 60_000,
    width: 140,
    all: false,
    color: false,
    ...over,
  });
}

const textOf = (lines: string[]): string => lines.join("\n");

/** Terminal column width matching src/watch.ts (combining marks 0, common wide/emoji ranges 2). */
function cols(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x0300 && cp <= 0x036f) continue;
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1f64f) ||
      (cp >= 0x1f900 && cp <= 0x1f9ff) ||
      (cp >= 0x20000 && cp <= 0x3fffd);
    w += wide ? 2 : 1;
  }
  return w;
}
const lineWith = (lines: string[], needle: string): string => {
  const found = lines.find((l) => l.includes(needle));
  if (found === undefined) throw new Error(`no line containing ${needle}`);
  return found;
};

describe("renderFrame", () => {
  it("says when a done job passed only on the second gate run", () => {
    const job = makeJob("job-9d10", {
      state: "done", endedAt: iso(BASE - 60_000), verification: { command: "npm test", ok: true, runs: 2 },
    });
    expect(textOf(render([job]))).toContain("passed on the second gate run");
  });

  it("hides merged/cancelled and old finished jobs by default; --all shows them", () => {
    const jobs = [
      makeJob("job-a1f3", { task: "add watch" }),
      makeJob("job-5e21", { state: "queued", task: "wait", startedAt: undefined, lastActivityAt: undefined }),
      makeJob("job-9d10", {
        state: "done", task: "map runner",
        startedAt: iso(BASE - 7 * 60_000), endedAt: iso(BASE - 5 * 60_000),
      }),
      makeJob("job-9d11", {
        state: "done", task: "old done",
        startedAt: iso(BASE - 13 * 60_000), endedAt: iso(BASE - 11 * 60_000),
      }),
      makeJob("job-77aa", {
        state: "failed", task: "bad task", error: "boom\nsecond line",
        startedAt: iso(BASE - 2 * 60_000), endedAt: iso(BASE - 60_000),
      }),
      makeJob("job-1111", {
        state: "merged", task: "merged one",
        startedAt: iso(BASE - 2 * 60_000), endedAt: iso(BASE - 60_000),
      }),
      makeJob("job-2222", {
        state: "cancelled", task: "cancelled one",
        startedAt: iso(BASE - 2 * 60_000), endedAt: iso(BASE - 60_000),
      }),
    ];

    const shown = textOf(render(jobs));
    expect(shown).toContain("a1f3");
    expect(shown).toContain("5e21");
    expect(shown).toContain("9d10");
    expect(shown).toContain("77aa");
    expect(shown).toContain("boom");
    expect(shown).not.toContain("second line");
    expect(shown).not.toContain("9d11");
    expect(shown).not.toContain("1111");
    expect(shown).toContain("2222");

    const all = textOf(render(jobs, { all: true }));
    for (const tail of ["a1f3", "5e21", "9d10", "9d11", "77aa", "1111", "2222"]) {
      expect(all).toContain(tail);
    }
  });

  it("shows up to the 3 latest actions for a running job", () => {
    const j = makeJob("job-bbbb");
    const actions = ["Read src/a.ts", "Edit src/a.ts", "Bash npm test", "Grep foo", "Write src/b.ts"];
    const lines = render([j], { activity: new Map([[j.id, actions]]) });
    const actionLines = lines.filter((l) => l.startsWith("    "));
    expect(actionLines.map((l) => l.trim())).toEqual(["Bash npm test", "Grep foo", "Write src/b.ts"]);
    expect(textOf(lines)).not.toContain("Read src/a.ts");
    expect(textOf(lines)).not.toContain("Edit src/a.ts");

    const record = render([j], { activity: { [j.id]: ["Only one"] } });
    expect(textOf(record)).toContain("    Only one");
  });

  it("shows 'quiet <age>' at 60s idle or more and 'last action Ns ago' before that", () => {
    const startedAt = iso(BASE - 600_000);
    const recent = makeJob("job-aaaa", { startedAt, lastActivityAt: iso(BASE - 59_000) });
    const quiet60 = makeJob("job-bbbb", { startedAt, lastActivityAt: iso(BASE - 60_000) });
    const quiet3m = makeJob("job-cccc", { startedAt, lastActivityAt: iso(BASE - 180_000) });
    const lines = render([recent, quiet60, quiet3m]);

    const recentLine = lineWith(lines, "aaaa");
    expect(recentLine).toContain("last action 59s ago");
    expect(recentLine).not.toContain("quiet");
    expect(recentLine).toContain("10:00");

    const quiet60Line = lineWith(lines, "bbbb");
    expect(quiet60Line).toContain("quiet 60s");
    expect(quiet60Line).not.toContain("last action");

    expect(lineWith(lines, "cccc")).toContain("quiet 3m");
  });

  it("ignores a lastActivityAt carried over from a previous run", () => {
    const resumed = makeJob("job-f00d", {
      runCount: 2,
      startedAt: iso(BASE - 30_000),
      lastActivityAt: iso(BASE - 900_000),
    });
    const line = lineWith(render([resumed]), "f00d");
    expect(line).not.toContain("quiet");
    expect(line).not.toContain("⚠");
    expect(line).not.toContain("(stall at");
    expect(line).toContain("last action 30s ago");
  });

  it("adds the warning marker and '(stall at Nm)' once idle reaches half the stall limit", () => {
    const warn = makeJob("job-c4e8", {
      startedAt: iso(BASE - 10 * 60_000), lastActivityAt: iso(BASE - 8 * 60_000),
    });
    const ok = makeJob("job-d4e8", {
      startedAt: iso(BASE - 10 * 60_000), lastActivityAt: iso(BASE - 7 * 60_000),
    });
    const lines = render([warn, ok], { stallMs: 15 * 60_000 });

    const warnLine = lineWith(lines, "c4e8");
    expect(warnLine).toContain("⚠");
    expect(warnLine).toContain("quiet 8m");
    expect(warnLine).toContain("(stall at 15m)");

    const okLine = lineWith(lines, "d4e8");
    expect(okLine).not.toContain("⚠");
    expect(okLine).not.toContain("(stall at");
    expect(okLine).toContain("quiet 7m");
  });

  it("shows blocked-by for a queued job whose dependency is not done", () => {
    const dep = makeJob("job-a1f3");
    const waiting = makeJob("job-5e21", {
      state: "queued", task: "waits for a1f3", startedAt: undefined, lastActivityAt: undefined,
      dependsOn: ["job-a1f3"],
    });
    const waitingLine = lineWith(render([dep, waiting]), "5e21");
    expect(waitingLine).toContain("queued");
    expect(waitingLine).toContain("(blocked: a1f3)");

    const done = makeJob("job-a1f3", {
      state: "done", startedAt: iso(BASE - 100_000), endedAt: iso(BASE - 1_000),
    });
    const ready = makeJob("job-6e21", {
      state: "queued", task: "ready", startedAt: undefined, lastActivityAt: undefined,
      dependsOn: ["job-a1f3"],
    });
    const readyLine = lineWith(render([done, ready]), "6e21");
    expect(readyLine).not.toContain("blocked");
  });

  it("truncates every line to the requested width", () => {
    const long = "x".repeat(200);
    const j = makeJob("job-1234", { role: "very-long-role-name", task: long });
    const width = 40;
    const lines = render([j], { width, activity: new Map([[j.id, [long]]]) });
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(cols(line)).toBeLessThanOrEqual(width);
    }
    expect(lines.some((l) => l.endsWith("…"))).toBe(true);
  });

  it("truncates and pads by display columns for wide characters", () => {
    const cjk = "重构终端监视视图并测试宽度截断行为".repeat(4);
    const j = makeJob("job-8888", { role: "角色名称", task: cjk });
    const width = 48;
    const lines = render([j], { width, activity: new Map([[j.id, [cjk]]]) });
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(cols(line)).toBeLessThanOrEqual(width);
    }
    expect(lines.some((l) => l.endsWith("…"))).toBe(true);
  });

  it("strips control characters from task, role and error text", () => {
    const j = makeJob("job-5151", { role: "cod\x1ber", task: "hi\x1b[31mred\x1b[0m" });
    const out = textOf(render([j]));
    expect(out).not.toContain("\x1b");
    const failed = makeJob("job-5252", { state: "failed", task: "x", error: "line\u0007one\nsecond" });
    const fout = textOf(render([failed]));
    expect(fout).not.toContain("\u0007");
    expect(fout).toContain("line one");
  });

  it("blocks a queued dependent on a done dependency only in merged mode", () => {
    const dep = makeJob("job-a1f3", {
      state: "done", startedAt: iso(BASE - 100_000), endedAt: iso(BASE - 1_000),
    });
    const doneMode = makeJob("job-7a01", {
      state: "queued", startedAt: undefined, lastActivityAt: undefined, dependsOn: ["job-a1f3"],
    });
    const mergedMode = makeJob("job-7a02", {
      state: "queued", startedAt: undefined, lastActivityAt: undefined,
      dependsOn: ["job-a1f3"], dependsOnMode: "merged",
    });
    const lines = render([dep, doneMode, mergedMode]);
    expect(lineWith(lines, "7a01")).not.toContain("blocked");
    expect(lineWith(lines, "7a02")).toContain("(blocked: a1f3)");
  });

  it("falls back to createdAt for idle and elapsed when running has no activity or start time", () => {
    const j = makeJob("job-6b6b", { startedAt: undefined, lastActivityAt: undefined });
    const line = lineWith(render([j]), "6b6b");
    expect(line).toContain("running");
    expect(line).toContain("02:00");
    expect(line).toContain("quiet 2m");
  });

  it("emits no ANSI escape codes when color is false, and colours when true", () => {
    const j = makeJob("job-7c00");
    const plain = render([j], { color: false, activity: new Map([[j.id, ["Read x"]]]) });
    expect(plain.join("\n")).not.toMatch(/\x1b\[/);
    const colored = render([j], { color: true, activity: new Map([[j.id, ["Read x"]]]) });
    expect(colored.join("\n")).toMatch(/\x1b\[/);
  });

  it("prints 'Waiting for jobs…' when nothing is shown", () => {
    expect(render([])).toEqual(["Waiting for jobs…"]);
    const oldMerged = makeJob("job-0001", {
      state: "merged", startedAt: iso(BASE - 120_000), endedAt: iso(BASE - 60_000),
    });
    expect(render([oldMerged])).toEqual(["Waiting for jobs…"]);
  });

  it("shows state counts, token totals and the quit hint in the footer", () => {
    const a = makeJob("job-a001", { tokens: { input: 100, output: 20, cacheRead: 30 } });
    const b = makeJob("job-b002", { tokens: { input: 5, output: 7, cacheRead: 0 } });
    const q = makeJob("job-c003", { state: "queued", startedAt: undefined, lastActivityAt: undefined });
    const d = makeJob("job-d004", {
      state: "done", startedAt: iso(BASE - 200_000), endedAt: iso(BASE - 60_000),
    });
    const lines = render([a, b, q, d]);
    const footer = lineWith(lines, "tokens");
    expect(footer).toContain("2 running · 1 queued · 1 done");
    expect(footer).toContain("105/27");
    expect(textOf(lines)).toContain("Ctrl-C to quit");
  });

  it("formats elapsed as mm:ss and h:mm:ss over an hour", () => {
    const running = makeJob("job-e001", {
      startedAt: iso(BASE - 134_000), lastActivityAt: iso(BASE - 1_000),
    });
    const finished = makeJob("job-e002", {
      state: "done", startedAt: iso(BASE - 3_783_000), endedAt: iso(BASE - 60_000),
    });
    const lines = render([running, finished]);
    expect(lineWith(lines, "e001")).toContain("02:14");
    expect(lineWith(lines, "e002")).toContain("1:02:03");
  });
});

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempRepo(): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "th-watch-")));
  dirs.push(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "T"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repo });
  writeFileSync(join(repo, "a.txt"), "a\n");
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

describe("watchCmd", () => {
  it("with once prints one plain frame (no ANSI) and returns", async () => {
    const repo = tempRepo();
    const id = "20260601-120000-a1f3";
    const dir = join(jobsDir(repo), id);
    mkdirSync(dir, { recursive: true });
    const nowIso = new Date().toISOString();
    const job: Job = {
      id,
      role: "coder",
      profileName: "p",
      task: "add harness watch",
      baseRef: "HEAD",
      branch: `harness/${id}`,
      worktree: join(repo, ".harness", "worktrees", id),
      state: "running",
      pid: process.pid,
      createdAt: nowIso,
      startedAt: nowIso,
      lastActivityAt: nowIso,
    };
    writeFileSync(join(dir, "job.json"), JSON.stringify(job));
    writeFileSync(
      join(dir, "stream.jsonl"),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "src/cli.ts" } }] },
      }) + "\n",
    );

    const chunks: string[] = [];
    const io: WatchIO = {
      write: (s: string) => { chunks.push(s); },
      isTTY: false,
      columns: 100,
    };
    await watchCmd(repo, { once: true }, io);

    expect(chunks).toHaveLength(1);
    const output = chunks[0];
    expect(output).toContain("a1f3");
    expect(output).toContain("running");
    expect(output).toContain("Read src/cli.ts");
    expect(output).not.toMatch(/\x1b\[/);
    expect(output.endsWith("\n")).toBe(true);
  });

  it("does not tick, lock or modify job state (read-only snapshot)", async () => {
    const repo = tempRepo();
    mkdirSync(join(repo, ".harness"), { recursive: true });
    writeFileSync(
      join(repo, ".harness", "config.yaml"),
      `maxParallel: 3
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
`,
    );
    const deadPid = 2147483646;
    const runId = "20260601-090000-dead";
    const queId = "20260601-090001-queu";
    const old = iso(BASE - 60 * 60_000);
    const running: Job = {
      id: runId, role: "coder", profileName: "go", task: "stuck", baseRef: "HEAD",
      branch: `harness/${runId}`, worktree: join(repo, ".harness", "worktrees", runId),
      state: "running", pid: deadPid, helperPid: deadPid, createdAt: old, startedAt: old,
    };
    const queued: Job = {
      id: queId, role: "coder", profileName: "go", task: "wait", baseRef: "HEAD",
      branch: `harness/${queId}`, worktree: join(repo, ".harness", "worktrees", queId),
      state: "queued", createdAt: iso(BASE),
    };
    const runDir = join(jobsDir(repo), runId);
    const queDir = join(jobsDir(repo), queId);
    mkdirSync(runDir, { recursive: true });
    mkdirSync(queDir, { recursive: true });
    writeFileSync(join(runDir, "job.json"), JSON.stringify(running, null, 2) + "\n");
    writeFileSync(join(queDir, "job.json"), JSON.stringify(queued, null, 2) + "\n");
    const runBefore = readFileSync(join(runDir, "job.json"));
    const queBefore = readFileSync(join(queDir, "job.json"));

    const chunks: string[] = [];
    await watchCmd(repo, { once: true }, {
      write: (s: string) => { chunks.push(s); }, isTTY: false, columns: 100,
    });

    const runAfter = readFileSync(join(runDir, "job.json"));
    const queAfter = readFileSync(join(queDir, "job.json"));
    expect(runAfter.equals(runBefore)).toBe(true);
    expect(queAfter.equals(queBefore)).toBe(true);
    expect(JSON.parse(runAfter.toString("utf8")).state).toBe("running");
    expect(JSON.parse(runAfter.toString("utf8")).error).toBeUndefined();
    expect(JSON.parse(queAfter.toString("utf8")).state).toBe("queued");
    const wtRoot = join(repo, ".harness", "worktrees");
    expect(existsSync(wtRoot) ? readdirSync(wtRoot) : []).toEqual([]);
    expect(chunks.join("")).toContain("dead");
  });

  function fakeInput(isTTY: boolean): WatchInputStream {
    return {
      isTTY,
      setRawMode() {},
      on() {},
      off() {},
      resume() {},
      pause() {},
    };
  }

  async function plainWithTimeoutGuard(repo: string, io: WatchIO): Promise<string[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 100);
    const chunks: string[] = [];
    try {
      await watchCmd(repo, { interval: 10 }, {
        ...io,
        write: (s: string) => { chunks.push(s); },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    return chunks;
  }

  it("prints one plain frame when stdin is missing or not a TTY even if stdout is a TTY", async () => {
    const repo = tempRepo();
    const id = "20260601-120000-a1f3";
    const dir = join(jobsDir(repo), id);
    mkdirSync(dir, { recursive: true });
    const nowIso = new Date().toISOString();
    writeFileSync(join(dir, "job.json"), JSON.stringify({
      id,
      role: "coder",
      profileName: "p",
      task: "add harness watch",
      baseRef: "HEAD",
      branch: `harness/${id}`,
      worktree: join(repo, ".harness", "worktrees", id),
      state: "running",
      pid: process.pid,
      createdAt: nowIso,
      startedAt: nowIso,
      lastActivityAt: nowIso,
    } satisfies Job));

    for (const input of [undefined, fakeInput(false)]) {
      const chunks = await plainWithTimeoutGuard(repo, {
        write: () => {},
        isTTY: true,
        columns: 100,
        input,
      });
      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toContain("a1f3");
      expect(chunks[0]).not.toMatch(/\x1b\[/);
      expect(chunks[0].endsWith("\n")).toBe(true);
    }
  });

  it("with --once prints one plain frame even when stdin and stdout are TTYs", async () => {
    const repo = tempRepo();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 100);
    const chunks: string[] = [];
    try {
      await watchCmd(repo, { once: true, interval: 10 }, {
        write: (s: string) => { chunks.push(s); },
        isTTY: true,
        columns: 100,
        input: fakeInput(true),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).not.toMatch(/\x1b\[/);
    expect(chunks[0].endsWith("\n")).toBe(true);
  });

  it("prints one plain frame when stdout is not a TTY even if stdin is a TTY", async () => {
    const repo = tempRepo();
    const chunks = await plainWithTimeoutGuard(repo, {
      write: () => {},
      isTTY: false,
      columns: 100,
      input: fakeInput(true),
    });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).not.toMatch(/\x1b\[/);
    expect(chunks[0].endsWith("\n")).toBe(true);
  });

  it("propagates a plain-frame write failure without leaving listeners", async () => {
    const repo = tempRepo();
    const before = process.listenerCount("SIGINT");
    let calls = 0;
    const io: WatchIO = {
      write: () => {
        calls++;
        throw new Error("write failed");
      },
      isTTY: true,
      columns: 80,
    };
    await expect(watchCmd(repo, { interval: 10 }, io)).rejects.toThrow("write failed");
    expect(process.listenerCount("SIGINT")).toBe(before);
    expect(calls).toBe(1);
  });
});
