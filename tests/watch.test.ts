import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderFrame, watchCmd, type WatchIO, type WatchInput } from "../src/watch.js";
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
const lineWith = (lines: string[], needle: string): string => {
  const found = lines.find((l) => l.includes(needle));
  if (found === undefined) throw new Error(`no line containing ${needle}`);
  return found;
};

describe("renderFrame", () => {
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
    expect(shown).not.toContain("2222");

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
      expect(Array.from(line).length).toBeLessThanOrEqual(width);
    }
    expect(lines.some((l) => l.endsWith("…"))).toBe(true);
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

  it("redraws in place on a TTY and restores the cursor on abort", async () => {
    const repo = tempRepo();
    const controller = new AbortController();
    const chunks: string[] = [];
    const io: WatchIO = {
      write: (s: string) => {
        chunks.push(s);
        if (s.includes("\x1b[J")) controller.abort();
      },
      isTTY: true,
      columns: 80,
      signal: controller.signal,
    };
    await watchCmd(repo, { interval: 10 }, io);
    const output = chunks.join("");
    expect(output).toContain("\x1b[?25l");
    expect(output).toContain("\x1b[H");
    expect(output).toContain("\x1b[K");
    expect(output).toContain("\x1b[J");
    expect(output).toContain("\x1b[?25h");
  });
});
