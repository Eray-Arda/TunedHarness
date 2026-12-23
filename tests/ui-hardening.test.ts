import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobManager, jobsDir, type Job } from "../src/jobs.js";
import { displayWidth, padRight, truncate, wrap } from "../src/text.js";
import { readTranscript } from "../src/transcript.js";
import { MAX_CACHED_ENTRIES, runWatchApp } from "../src/watch-app.js";
import { renderLine } from "../src/watch-format.js";
import { createKeyParser, parseKeys } from "../src/watch-state.js";
import { renderView } from "../src/watch-view.js";
import { renderFrame, type WatchIO } from "../src/watch.js";

const dirs: string[] = [];
const quits: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (quits.length) await quits.pop()!();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "th-ui-")));
  dirs.push(d);
  return d;
}

function makeRepo(): string {
  const repo = tmp();
  execFileSync("git", ["init", "-q"], { cwd: repo });
  return repo;
}

function makeJob(repo: string, tail: string, over: Partial<Job> = {}): Job {
  const id = `20260601-120000-${tail}`;
  const now = new Date().toISOString();
  return {
    id, role: "coder", profileName: "go", task: `task ${tail}`, baseRef: "HEAD", branch: `harness/${id}`,
    worktree: join(repo, ".harness", "worktrees", id), state: "running",
    createdAt: now, startedAt: now, lastActivityAt: now, ...over,
  };
}

function writeJob(repo: string, job: Job, stream?: string): string {
  const dir = join(jobsDir(repo), job.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "job.json"), JSON.stringify(job));
  if (stream !== undefined) writeFileSync(join(dir, "stream.jsonl"), stream);
  return dir;
}

const line = (event: object) => JSON.stringify(event) + "\n";
const say = (...texts: string[]) =>
  line({ type: "assistant", message: { content: texts.map((text) => ({ type: "text", text })) } });

function startApp(repo: string, rows = 24) {
  let onData: (d: string) => void = () => {};
  let resize: () => void = () => {};
  let frame = "";
  const io: WatchIO = {
    write: (s) => { if (s.startsWith("\x1b[H")) frame = s; },
    isTTY: true,
    columns: 100,
    input: {
      isTTY: true,
      setRawMode: () => {},
      on: (_e, cb) => { onData = cb; },
      off: () => {},
      resume: () => {},
      pause: () => {},
    },
    size: () => ({ columns: 100, rows }),
    onResize: (cb) => { resize = cb; return () => {}; },
  };
  const done = runWatchApp(repo, new JobManager(repo), io, { all: false, color: false, intervalMs: 60_000 });
  quits.push(async () => { onData("\x1b"); onData("\x1b"); await done; });
  const text = () => frame.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  return {
    send: (d: string) => onData(d),
    refresh: () => resize(),
    text,
    click: (needle: string) => {
      const y = text().split("\r\n").findIndex((l) => l.includes(needle)) + 1;
      expect(y).toBeGreaterThan(0);
      onData(`\x1b[<0;5;${y}M`);
    },
  };
}

describe("wide emoji", () => {
  it("measures emoji and VS16 symbols as two columns", () => {
    for (const s of ["🚀", "✅", "❌", "⭐", "🟢", "⚡", "⚠️", "✅\ufe0f", "❤️"]) {
      expect([s, displayWidth(s)]).toEqual([s, 2]);
    }
    expect(displayWidth("⚠")).toBe(1);
  });

  it("truncate, wrap, padRight and renderLine agree with displayWidth", () => {
    const s = "a🚀✅\ufe0f❤️ b⚠️".repeat(8);
    for (let w = 2; w <= 30; w++) {
      expect(displayWidth(truncate(s, w))).toBeLessThanOrEqual(w);
      for (const part of wrap(s, w)) {
        expect(displayWidth(part)).toBeLessThanOrEqual(w);
        expect(part.startsWith("\ufe0f")).toBe(false);
      }
      expect(displayWidth(renderLine([{ text: s }], w, false))).toBeLessThanOrEqual(w);
      expect(displayWidth(padRight("🚀", w))).toBe(w);
    }
    expect(truncate("ab✅\ufe0fcd", 5)).toBe("ab✅\ufe0f…");
  });
});

describe("Alt key combinations", () => {
  it("swallows Alt combinations sent in one chunk", () => {
    for (const s of ["\x1b\x7f", "\x1bb", "\x1bf", "\x1bd", "\x1b\r", "\x1bé", "\x1b\x1b[D", "\x1b\x1bOC"]) {
      expect([s, parseKeys(s)]).toEqual([s, []]);
      expect([s, createKeyParser()(s)]).toEqual([s, []]);
    }
    expect(parseKeys("\x1bbx")).toEqual([{ name: "char", ch: "x" }]);
  });

  it("keeps lone Esc, later keys, arrows, mouse and paste", () => {
    const feed = createKeyParser();
    expect(feed("\x1b")).toEqual([{ name: "escape" }]);
    expect(feed("b")).toEqual([{ name: "char", ch: "b" }]);
    expect(feed("\x1b\x1b")).toEqual([{ name: "escape" }, { name: "escape" }]);
    expect(feed("\x1b[A\x1bOB")).toEqual([{ name: "up" }, { name: "down" }]);
    expect(feed("\x1b[<0;1;2M")).toEqual([{ name: "mouse", button: 0, x: 1, y: 2, press: true }]);
    expect(feed("\x1b[200~\x1bb\x1b[201~")).toEqual([{ name: "paste", text: "\x1bb" }]);
    expect(feed("\x1b\x1b[200~a\x1b[201~")).toEqual([{ name: "escape" }, { name: "paste", text: "a" }]);
  });
});

describe("damaged job records", () => {
  it("renders a job with no task or role", () => {
    const job = { ...makeJob("/x", "bad1"), task: undefined, role: undefined } as unknown as Job;
    const base = {
      entries: [], messages: [], truncated: false, expanded: false, scroll: 0, input: "",
      color: false, width: 80, now: Date.now(), stallMs: 600_000,
    };
    for (const open of [false, true]) {
      for (const height of [4, 8, 20]) {
        expect(() => renderView({
          ...base, open, height, selected: job.id, rows: [{ job, activity: "", filesRead: 0 }],
        })).not.toThrow();
      }
    }
    expect(() => renderFrame({
      jobs: [job], activity: {}, now: Date.now(), stallMs: 600_000, width: 80, all: true, color: false,
    })).not.toThrow();
  });
});

describe("transcript retention", () => {
  it("reads more than 8 MB of tail by default", () => {
    const dir = tmp();
    const noise = line({ type: "stream_event", event: { pad: "x".repeat(1000) } });
    writeFileSync(join(dir, "stream.jsonl"), say("first words") + noise.repeat(9000));
    const read = readTranscript(dir);
    expect(read.truncated).toBe(false);
    expect(read.entries).toMatchObject([{ kind: "text", text: "first words" }]);
  });

  it("drops the oldest entries but keeps file count, tokens, scroll and thinking toggles", () => {
    const repo = makeRepo();
    const readCall = line({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.txt" } }] },
    });
    const usage = line({ type: "system", subtype: "thinking_tokens", estimated_tokens_delta: 77 });
    const filler = Array.from({ length: MAX_CACHED_ENTRIES - 10 }, (_, i) => `entry ${i}.`);
    const thought = line({ type: "assistant", message: { content: [{ type: "thinking", thinking: "plan\nsecret step" }] } });
    const job = makeJob(repo, "trim");
    const dir = writeJob(repo, job, readCall + usage + say("oldest words") + say(...filler) + thought + say("newest words"));
    // Tall enough to show every retained line, so dropped entries are visible by their absence.
    const app = startApp(repo, MAX_CACHED_ENTRIES * 2 + 500);
    app.send("\r");
    app.click("▸ thinking");
    expect(app.text()).toContain("secret step");
    expect(app.text()).toContain("oldest words");
    app.send("\x1b[A\x1b[A\x1b[A");
    appendFileSync(join(dir, "stream.jsonl"), say(...Array.from({ length: 20 }, (_, i) => `later ${i}.`)));
    app.refresh();
    const text = app.text();
    expect(text).toContain("(earlier output not shown)");
    expect(text).not.toContain("oldest words");
    expect(text).toContain("secret step");
    expect(text).toContain("later 19.");
    expect(text).toContain("1 files read");
    expect(text).toContain("~77 tok");
  }, 60_000);

  it("stays the same distance from the newest line when entries are trimmed", () => {
    const repo = makeRepo();
    const words = Array.from({ length: MAX_CACHED_ENTRIES }, (_, i) => `entry ${i}.`);
    const dir = writeJob(repo, makeJob(repo, "scrl"), say(...words));
    const app = startApp(repo);
    app.send("\r");
    app.send("\x1b[A\x1b[A\x1b[A\x1b[A");
    appendFileSync(join(dir, "stream.jsonl"), say(...Array.from({ length: 20 }, (_, i) => `later ${i}.`)));
    app.refresh();
    // Each entry is one line plus a blank one, so four lines up hides the last two entries.
    expect(app.text()).toContain("later 17.");
    expect(app.text()).not.toContain("later 18.");
    expect(app.text()).not.toContain("later 19.");
  }, 60_000);

  it("forgets the transcript of a helper that left the list", () => {
    const repo = makeRepo();
    const old = makeJob(repo, "aaaa", { state: "done", endedAt: new Date().toISOString() });
    writeJob(repo, old, say("before"));
    writeJob(repo, makeJob(repo, "bbbb"), say("other"));
    const app = startApp(repo);
    app.click("aaaa");
    expect(app.text()).toContain("before");
    app.send("\x1b");
    app.click("bbbb");
    writeJob(repo, { ...old, endedAt: "2000-01-01T00:00:00.000Z" }, say("after!"));
    app.refresh();
    writeJob(repo, old);
    app.send("\x1b");
    app.click("aaaa");
    expect(app.text()).toContain("after!");
    expect(app.text()).not.toContain("before");
  });
});
