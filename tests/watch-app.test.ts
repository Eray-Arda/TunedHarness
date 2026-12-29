import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobManager, jobsDir, type Job, type MessageResult } from "../src/jobs.js";
import { listMessages } from "../src/messages.js";
import { displayWidth } from "../src/text.js";
import { runWatchApp } from "../src/watch-app.js";
import { watchCmd, type WatchIO, type WatchInputStream } from "../src/watch.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-watch-app-"));
  dirs.push(d);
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

function makeJob(repo: string, tail: string, over: Partial<Job> = {}): Job {
  const id = `20260601-120000-${tail}`;
  const now = new Date().toISOString();
  return {
    id,
    role: "coder",
    profileName: "go",
    task: `task ${tail}`,
    baseRef: "HEAD",
    branch: `harness/${id}`,
    worktree: join(repo, ".harness", "worktrees", id),
    state: "running",
    createdAt: now,
    startedAt: now,
    lastActivityAt: now,
    ...over,
  };
}

function writeJob(repo: string, job: Job, stream = ""): string {
  const dir = join(jobsDir(repo), job.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 2) + "\n");
  if (stream) writeFileSync(join(dir, "stream.jsonl"), stream);
  return dir;
}

function readJobState(repo: string, id: string): string {
  return JSON.parse(readFileSync(join(jobsDir(repo), id, "job.json"), "utf8")).state as string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(cond: () => boolean, ms = 1500): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(5);
  }
  if (!cond()) throw new Error("waitFor timed out");
}

class FakeInput implements WatchInputStream {
  isTTY: boolean;
  raw: boolean[] = [];
  resumed = 0;
  paused = 0;
  private listeners = new Set<(d: Buffer | string) => void>();
  constructor(isTTY = true) {
    this.isTTY = isTTY;
  }
  setRawMode(v: boolean): void {
    this.raw.push(v);
  }
  on(e: "data", cb: (d: Buffer | string) => void): void {
    if (e === "data") this.listeners.add(cb);
  }
  off(e: "data", cb: (d: Buffer | string) => void): void {
    if (e === "data") this.listeners.delete(cb);
  }
  resume(): void {
    this.resumed++;
  }
  pause(): void {
    this.paused++;
  }
  emitData(d: Buffer | string): void {
    for (const cb of [...this.listeners]) cb(d);
  }
  listenerCount(): number {
    return this.listeners.size;
  }
}

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const visible = (s: string): string => s.replace(ANSI_RE, "");
const CLEAR_LINE = "\x1b[K";
const CLEAR_BELOW = "\x1b[J";

/** Lines of the last painted frame chunk (a chunk starting with cursor home). */
function frameLinesOf(chunk: string): string[] {
  if (!chunk.startsWith("\x1b[H")) return [];
  let body = chunk.slice(3);
  if (body.endsWith(CLEAR_BELOW)) body = body.slice(0, -CLEAR_BELOW.length);
  if (body.length === 0) return [];
  return body.split("\r\n").map((l) => (l.endsWith(CLEAR_LINE) ? l.slice(0, -CLEAR_LINE.length) : l));
}

interface AppHandle {
  input: FakeInput;
  chunks: string[];
  output(): string;
  lastFrameText(): string;
  resize(columns: number, rows: number): void;
  done: boolean;
  promise: Promise<void>;
  quit(): Promise<void>;
}

const apps: AppHandle[] = [];

afterEach(async () => {
  for (const app of apps) {
    if (!app.done) {
      app.input.emitData("\x1b\x1b\x1b");
      try { await app.promise; } catch { /* ignore */ }
    }
  }
  apps.length = 0;
});

function startApp(
  repo: string,
  mgr: JobManager,
  opts: { size?: { columns: number; rows: number }; intervalMs?: number; color?: boolean } = {},
): AppHandle {
  const input = new FakeInput(true);
  const chunks: string[] = [];
  let resizeCb: (() => void) | undefined;
  const dims = opts.size ?? { columns: 100, rows: 24 };
  let dimState = { ...dims };
  const io: WatchIO = {
    write: (s: string) => { chunks.push(s); },
    isTTY: true,
    columns: dimState.columns,
    input,
    size: () => ({ columns: dimState.columns, rows: dimState.rows }),
    onResize: (cb: () => void) => {
      resizeCb = cb;
      return () => { if (resizeCb === cb) resizeCb = undefined; };
    },
  };
  const promise = runWatchApp(repo, mgr, io, {
    all: false,
    color: opts.color === true,
    intervalMs: opts.intervalMs ?? 1000,
  });
  const handle: AppHandle = {
    input,
    chunks,
    output: () => chunks.join(""),
    lastFrameText: () => visible(frameLinesOf(chunks[chunks.length - 1] ?? "").join("\n")),
    resize: (columns: number, rows: number) => {
      dimState = { columns, rows };
      resizeCb?.();
    },
    done: false,
    promise,
    quit: async () => {
      input.emitData("\x1b\x1b\x1b");
      await promise;
    },
  };
  void promise.then(() => { handle.done = true; }, () => { handle.done = true; });
  apps.push(handle);
  return handle;
}

describe("runWatchApp", () => {
  it("opens the selected helper with enter to show its transcript, and escapes back then quits", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "a1f3");
    writeJob(
      repo, job,
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "hello from helper" }] } }) + "\n",
    );
    const app = startApp(repo, new JobManager(repo));
    app.input.emitData("\r"); // open the selected helper
    const screen = app.lastFrameText();
    expect(screen).toContain("▌● a1f3");
    expect(screen).toContain("hello from helper");
    expect(screen).toContain("esc back");

    app.input.emitData("\x1b");
    expect(app.done).toBe(false);
    expect(app.lastFrameText()).not.toContain("hello from helper");
    expect(app.lastFrameText()).toContain("enter open");
    app.input.emitData("\x1b");
    await app.promise;
    expect(app.done).toBe(true);
  });

  it("refreshes live token estimates from appended events and reconciles to reported totals", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "live", { tokens: { input: 100, output: 50, cacheRead: 10 } });
    const other = makeJob(repo, "done", { state: "done", endedAt: new Date().toISOString(), tokens: { input: 200, output: 100, cacheRead: 0 } });
    writeJob(repo, other);
    const dir = writeJob(repo, job);
    const file = join(dir, "stream.jsonl");
    const append = (event: object) => appendFileSync(file, JSON.stringify(event) + "\n");
    const stream = (event: object) => append({ type: "stream_event", event });
    const app = startApp(repo, new JobManager(repo), { intervalMs: 20 });
    expect(app.lastFrameText()).toContain("450 tok total");
    append({ type: "system", subtype: "thinking_tokens", estimated_tokens_delta: 20 });
    await waitFor(() => app.lastFrameText().includes("~170 tok"));
    expect(app.lastFrameText()).toContain("~470 tok total");
    append({ type: "system", subtype: "thinking_tokens", estimated_tokens_delta: 10 });
    await waitFor(() => app.lastFrameText().includes("~180 tok"));
    // The final assistant event for that message has no usage (as with the Go backend).
    append({ type: "assistant", message: { id: "m1", usage: { input_tokens: 0, output_tokens: 0 }, content: [] } });
    stream({ type: "message_start", message: { id: "m2", usage: { input_tokens: 100, output_tokens: 0 } } });
    stream({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "abcd".repeat(10) } });
    append({ type: "system", subtype: "thinking_tokens", estimated_tokens_delta: 10 });
    stream({ type: "content_block_delta", delta: { type: "text_delta", text: "abcd".repeat(10) } });
    await waitFor(() => app.lastFrameText().includes("~300 tok"));
    append({ type: "assistant", message: { id: "m2", usage: { input_tokens: 100, output_tokens: 10 }, content: [] } });
    stream({ type: "message_delta", usage: { output_tokens: 30 } });
    stream({ type: "message_stop" });
    await waitFor(() => app.lastFrameText().includes("~310 tok"));
    expect(app.lastFrameText()).toContain("~610 tok total");
    append({ type: "result", usage: { input_tokens: 220, output_tokens: 60 }, modelUsage: { m: { inputTokens: 400, outputTokens: 100 } } });
    await waitFor(() => app.lastFrameText().includes("800 tok total"));
    expect(app.lastFrameText()).not.toContain("~800 tok total");
    expect(app.lastFrameText().split("\n").find(l => l.includes("● live"))).toContain("500 tok");
    append({ type: "system", subtype: "thinking_tokens", estimated_tokens_delta: 20 });
    await waitFor(() => app.lastFrameText().includes("~520 tok"));
    writeJob(repo, { ...job, state: "done", endedAt: new Date().toISOString(), tokens: { input: 600, output: 120, cacheRead: 0 } });
    await waitFor(() => app.lastFrameText().includes("1k tok total"));
    expect(app.lastFrameText()).not.toContain("~");
    // A resumed run keeps the recorded usage while counting only new stream events.
    const streamStartOffset = readFileSync(file).length;
    writeJob(repo, { ...job, runCount: 2, streamStartOffset, tokens: { input: 600, output: 120, cacheRead: 0 } });
    append({ type: "harness", subtype: "run", run: 2 });
    append({ type: "system", subtype: "thinking_tokens", estimated_tokens_delta: 100 });
    await waitFor(() => app.lastFrameText().includes("~820 tok"));
    expect(app.lastFrameText()).toContain("~1.1k tok total");
    await app.quit();
  });

  it("shows the generation speed in tok/s for a running job whose stream grows", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "spd0");
    const dir = writeJob(repo, job);
    const file = join(dir, "stream.jsonl");
    const append = (event: object) => appendFileSync(file, JSON.stringify(event) + "\n");
    const stream = (event: object) => append({ type: "stream_event", event });
    // The first output sample starts the speed clock; no rate is shown until the stream grows.
    stream({ type: "message_start", message: { id: "m1", usage: { input_tokens: 10, output_tokens: 0 } } });
    stream({ type: "content_block_delta", delta: { type: "text_delta", text: "abcd" } });
    const app = startApp(repo, new JobManager(repo), { intervalMs: 20 });
    expect(app.lastFrameText()).not.toContain("tok/s");
    await sleep(1200);
    stream({ type: "content_block_delta", delta: { type: "text_delta", text: "b".repeat(400) } });
    await waitFor(() => app.lastFrameText().includes("tok/s"), 3000);
    const line = app.lastFrameText().split("\n").find(l => l.includes("● spd0"));
    expect(line).toContain("tok/s");
    await app.quit();
  });

  it("opens a helper by clicking its row or goal, including after scrolling the list", async () => {
    const repo = makeRepo();
    for (let i = 0; i < 6; i++) {
      const tail = `${i}`.padStart(4, "0");
      const job = { ...makeJob(repo, tail), goal: `goal ${tail}` };
      writeJob(repo, job, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `answer ${tail}` }] } }) + "\n");
    }
    const app = startApp(repo, new JobManager(repo));
    const click = (text: string) => {
      const lines = frameLinesOf(app.chunks[app.chunks.length - 1] ?? "").map(visible);
      const y = lines.findIndex((line) => line.includes(text)) + 1;
      expect(y).toBeGreaterThan(0);
      app.input.emitData(`\x1b[<0;5;${y}M`);
      app.input.emitData(`\x1b[<0;5;${y}m`);
    };
    click("harness");
    expect(app.lastFrameText()).toContain("enter open");
    click("goal 0001");
    expect(app.lastFrameText()).toContain("answer 0001");
    expect(app.lastFrameText()).toContain("▌● 0001");
    app.input.emitData("\x1b");
    app.resize(100, 5);
    for (let i = 0; i < 4; i++) app.input.emitData("\x1b[<65;5;2M");
    click("● 0005");
    app.resize(100, 24);
    expect(app.lastFrameText()).toContain("answer 0005");
    expect(app.lastFrameText()).toContain("▌● 0005");
    await app.quit();
  });

  it("returns to the list by clicking Back, preserving the draft and resetting the send mode", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "back");
    const dir = writeJob(repo, job);
    const app = startApp(repo, new JobManager(repo));
    const click = (x: number, y: number) => {
      app.input.emitData(`\x1b[<0;${x};${y}M`);
      app.input.emitData(`\x1b[<0;${x};${y}m`);
    };
    click(5, 2);
    expect(app.lastFrameText()).toContain("[← Back]");
    app.input.emitData("saved draft");
    app.input.emitData("\t");
    expect(app.lastFrameText()).toContain("interrupt now");
    click(5, 1); // The rest of the header is not the Back button.
    expect(app.lastFrameText()).toContain("saved draft");
    app.input.emitData("\x18"); // A pending stop should not swallow a Back click.
    expect(app.lastFrameText()).toContain("press ctrl+x again");
    click(100, 1);
    expect(app.lastFrameText()).toContain("enter open");
    expect(app.lastFrameText()).not.toContain("[← Back]");
    expect(app.lastFrameText()).not.toContain("saved draft");
    expect(readJobState(repo, job.id)).toBe("running");
    click(5, 2);
    expect(app.lastFrameText()).toContain("saved draft");
    expect(app.lastFrameText()).toContain("enter send (queue)");
    expect(listMessages(dir)).toHaveLength(0);
    app.resize(18, 4);
    expect(app.lastFrameText().split("\n")[0]).toMatch(/←$/);
    click(18, 1);
    expect(app.lastFrameText().split("\n")[0]).not.toContain("←");
    expect(app.lastFrameText()).not.toContain("saved draft");
    await app.quit();
  });

  it("selects helpers with arrows and opens them with enter, keeping drafts per helper", async () => {
    const repo = makeRepo();
    const a = makeJob(repo, "aaaa");
    const b = makeJob(repo, "bbbb");
    const dirA = writeJob(repo, a);
    const dirB = writeJob(repo, b);
    const app = startApp(repo, new JobManager(repo));
    expect(app.lastFrameText()).toContain("▌● aaaa");
    expect(app.lastFrameText()).toContain("enter open");

    // Tab no longer switches helpers.
    app.input.emitData("\t");
    expect(app.lastFrameText()).toContain("▌● aaaa");

    // Arrows move the selection in the list without opening the helper.
    app.input.emitData("\x1b[B");
    expect(app.lastFrameText()).toContain("▌● bbbb");
    expect(app.lastFrameText()).toContain("enter open");
    app.input.emitData("\r");
    expect(app.lastFrameText()).toContain("esc back");
    app.input.emitData("to-b");

    app.input.emitData("\x1b");
    app.input.emitData("\x1b[A");
    expect(app.lastFrameText()).toContain("▌● aaaa");
    app.input.emitData("\r");
    expect(app.lastFrameText()).not.toContain("to-b");
    app.input.emitData("to-a");
    app.input.emitData("\r");
    await waitFor(() => listMessages(dirA).length === 1);
    expect(listMessages(dirA)[0].text).toBe("to-a");
    expect(listMessages(dirB).length).toBe(0);

    app.input.emitData("\x1b");
    app.input.emitData("\x1b[B");
    app.input.emitData("\r");
    expect(app.lastFrameText()).toContain("▌● bbbb");
    expect(app.lastFrameText()).toContain("to-b");
    app.input.emitData("\r");
    await waitFor(() => listMessages(dirB).length === 1);
    expect(listMessages(dirB)[0].text).toBe("to-b");
    expect(listMessages(dirA).length).toBe(1);
    await app.quit();
  });

  it("never moves the selection by itself while the record exists, and moves to a neighbour when it is gone", async () => {
    const repo = makeRepo();
    const a = makeJob(repo, "aaaa");
    const b = makeJob(repo, "bbbb");
    writeJob(repo, a);
    writeJob(repo, b);
    const app = startApp(repo, new JobManager(repo));
    expect(app.lastFrameText()).toContain("▌● aaaa");
    app.input.emitData("\x1b[B");
    expect(app.lastFrameText()).toContain("▌● bbbb");

    writeJob(repo, makeJob(repo, "0000"));
    app.resize(100, 24);
    expect(app.lastFrameText()).toContain("▌● bbbb");

    rmSync(join(jobsDir(repo), b.id), { recursive: true, force: true });
    app.resize(100, 24);
    expect(app.lastFrameText()).toContain("▌● aaaa");
    await app.quit();
  });

  it("reads the transcript once and then picks up appended bytes on redraw", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "c0de");
    const dir = writeJob(
      repo, job,
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "first line" }] } }) + "\n",
    );
    const app = startApp(repo, new JobManager(repo));
    app.input.emitData("\r"); // open the selected helper
    expect(app.lastFrameText()).toContain("first line");
    expect(app.lastFrameText()).not.toContain("second line");

    appendFileSync(
      join(dir, "stream.jsonl"),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "second line" }] } }) + "\n",
    );
    app.input.emitData("\x1b[A");
    expect(app.lastFrameText()).toContain("first line");
    expect(app.lastFrameText()).toContain("second line");
    await app.quit();
  });

  it("sends typed text as a user message", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "bb01");
    const dir = writeJob(repo, job);
    const app = startApp(repo, new JobManager(repo));
    app.input.emitData("\r"); // open the selected helper
    expect(app.lastFrameText()).toContain("▌● bb01");

    app.input.emitData("hi");
    app.input.emitData("\r");
    await waitFor(() => listMessages(dir).length === 1);
    const m = listMessages(dir)[0];
    expect(m.from).toBe("user");
    expect(m.text).toBe("hi");
    expect(m.state).toBe("queued");

    await app.quit();
  });

  it("Tab toggles interrupt mode in the message box", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "bb03");
    writeJob(repo, job);
    const app = startApp(repo, new JobManager(repo));
    app.input.emitData("\r"); // open the selected helper
    expect(app.lastFrameText()).toContain("queue");
    expect(app.lastFrameText()).not.toContain("interrupt now");

    app.input.emitData("\t");
    const interrupting = app.lastFrameText();
    expect(interrupting).toContain("interrupt now");
    expect(interrupting).not.toContain("queue");

    app.input.emitData("\t");
    const queue = app.lastFrameText();
    expect(queue).toContain("queue");
    expect(queue).not.toContain("interrupt now");
    await app.quit();
  });

  it("sending in interrupt mode passes interrupt", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "bb04");
    writeJob(repo, job);
    const calls: {
      id: string; from: string; text: string;
      o?: { startOnly?: boolean; interrupt?: boolean };
    }[] = [];
    const fakeMgr = {
      listJobs: () => [job],
      message: async (
        id: string,
        from: string,
        text: string,
        o?: { startOnly?: boolean; interrupt?: boolean },
      ): Promise<MessageResult> => {
        calls.push({ id, from, text, o });
        return { ok: true, messageId: "m1", state: "running", delivery: "interrupting" };
      },
      cancel: () => job,
      startIfFree: () => false,
      tick: () => { throw new Error("tick called"); },
      status: () => { throw new Error("status called"); },
    } as unknown as JobManager;
    const app = startApp(repo, fakeMgr);
    app.input.emitData("\r"); // open the selected helper
    app.input.emitData("hi");
    app.input.emitData("\t");
    expect(app.lastFrameText()).toContain("interrupt now");
    app.input.emitData("\r");
    await waitFor(() => calls.length === 1);
    expect(calls).toEqual([
      { id: job.id, from: "user", text: "hi", o: { startOnly: true, interrupt: true } },
    ]);
    await waitFor(() => app.lastFrameText().includes("interrupting"));
    expect(app.lastFrameText()).toContain("interrupting");
    await app.quit();
  });

  it("mode resets to queue after a send", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "bb05");
    writeJob(repo, job);
    const calls: {
      text: string;
      o?: { startOnly?: boolean; interrupt?: boolean };
    }[] = [];
    const fakeMgr = {
      listJobs: () => [job],
      message: async (
        _id: string,
        _from: string,
        text: string,
        o?: { startOnly?: boolean; interrupt?: boolean },
      ): Promise<MessageResult> => {
        calls.push({ text, o });
        return { ok: true, messageId: `m${calls.length}`, state: "running", delivery: "interrupting" };
      },
      cancel: () => job,
      startIfFree: () => false,
      tick: () => { throw new Error("tick called"); },
      status: () => { throw new Error("status called"); },
    } as unknown as JobManager;
    const app = startApp(repo, fakeMgr);
    app.input.emitData("\r"); // open the selected helper
    app.input.emitData("one");
    app.input.emitData("\t");
    expect(app.lastFrameText()).toContain("interrupt now");
    app.input.emitData("\r");
    await waitFor(() => calls.length === 1);
    expect(calls[0].o).toEqual({ startOnly: true, interrupt: true });
    await waitFor(() => app.lastFrameText().includes("interrupting"));

    // No Tab before the second send: the box is back in queue mode.
    app.input.emitData("two");
    app.input.emitData("\r");
    await waitFor(() => calls.length === 2);
    expect(calls[1]).toEqual({ text: "two", o: { startOnly: true, interrupt: false } });
    await app.quit();
  });

  it("keeps a multi-byte character split across input chunks", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "bb02");
    const dir = writeJob(repo, job);
    const app = startApp(repo, new JobManager(repo));
    app.input.emitData("\r"); // open the selected helper
    const bytes = Buffer.from("é", "utf8");
    app.input.emitData(bytes.subarray(0, 1));
    app.input.emitData(bytes.subarray(1));
    app.input.emitData("\r");
    await waitFor(() => listMessages(dir).length === 1);
    expect(listMessages(dir)[0].text).toBe("é");
    await app.quit();
  });

  it("stops a running job after x x and warns about dependents", async () => {
    const repo = makeRepo();
    const running = makeJob(repo, "aaaa");
    const dependent = makeJob(repo, "bbbb", {
      state: "queued",
      startedAt: undefined,
      lastActivityAt: undefined,
      createdAt: new Date().toISOString(),
      dependsOn: [running.id],
    });
    writeJob(repo, running);
    writeJob(repo, dependent);
    const app = startApp(repo, new JobManager(repo));
    app.input.emitData("\r"); // open the selected helper
    expect(app.lastFrameText()).toContain("▌● aaaa");

    app.input.emitData("\x18");
    const confirm = app.lastFrameText();
    expect(confirm).toContain("press ctrl+x again to stop aaaa");
    expect(confirm).toContain("(1 waiting jobs will fail)");
    expect(readJobState(repo, running.id)).toBe("running");

    app.input.emitData("\x18");
    expect(readJobState(repo, running.id)).toBe("cancelled");
    expect(readJobState(repo, dependent.id)).toBe("failed");
    await app.quit();
  });

  it("say already finished when stopping a finished job", async () => {
    const repo = makeRepo();
    const done = makeJob(repo, "d001", {
      state: "done",
      createdAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
    });
    writeJob(repo, done);
    const app = startApp(repo, new JobManager(repo));
    app.input.emitData("\r"); // open the selected helper
    app.input.emitData("\x18");
    app.input.emitData("\x18");
    expect(app.lastFrameText()).toContain("already finished");
    expect(readJobState(repo, done.id)).toBe("done");
    await app.quit();
  });

  it("restores the terminal on quit", async () => {
    const repo = makeRepo();
    writeJob(repo, makeJob(repo, "c001"));
    const app = startApp(repo, new JobManager(repo));
    app.input.emitData("\r"); // open the selected helper
    expect(app.output()).toContain("\x1b[?1049h");
    expect(app.output()).toContain("\x1b[?2004h");
    expect(app.output()).toContain("\x1b[?25l");
    expect(app.output()).toContain("\x1b[?1000h\x1b[?1006h");

    app.input.emitData("\x1b\x1b");
    await app.promise;

    const out = app.output();
    expect(out).toContain("\x1b[?1000l\x1b[?1006l");
    expect(out).toContain("\x1b[?2004l");
    expect(out).toContain("\x1b[?25h");
    expect(out.endsWith("\x1b[?1049l")).toBe(true);
    expect(app.input.raw).toEqual([true, false]);
    expect(app.input.listenerCount()).toBe(0);
    expect(app.input.paused).toBeGreaterThan(0);
  });

  it("shows collapsed thinking, toggles the clicked block and keeps it across redraws without typing mouse text", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "th01");
    const dir = writeJob(
      repo,
      job,
      JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: "alpha reasoning first line" }] } }) + "\n" +
        JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: "beta reasoning first line\nsecond beta line" }] } }) + "\n" +
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "visible answer" }] } }) + "\n",
    );
    const app = startApp(repo, new JobManager(repo));
    app.input.emitData("\r"); // open the selected helper
    const rows = (): string[] => frameLinesOf(app.chunks[app.chunks.length - 1] ?? "").map(visible);
    let screen = rows().join("\n");
    expect(screen).toContain("▸ thinking · alpha reasoning first line   1 line");
    expect(screen).toContain("▸ thinking · beta reasoning first line");
    expect(screen).not.toContain("▾ thinking");

    const betaRow = rows().findIndex((l) => l.startsWith("▸ thinking · beta")) + 1;
    expect(betaRow).toBeGreaterThan(0);
    app.input.emitData(`\x1b[<0;5;${betaRow}M`);
    screen = rows().join("\n");
    expect(screen).toContain("▾ thinking");
    expect(screen).toContain("second beta line");
    expect(screen).toContain("▸ thinking · alpha reasoning first line");
    expect(screen).not.toContain("[<0;");

    appendFileSync(
      join(dir, "stream.jsonl"),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "fresh entry" }] } }) + "\n",
    );
    app.resize(100, 24);
    screen = rows().join("\n");
    expect(screen).toContain("▾ thinking");
    expect(screen).toContain("fresh entry");

    app.input.emitData("hi");
    expect(rows().some((l) => l === "› hi")).toBe(true);
    const headerRow = rows().findIndex((l) => l === "▾ thinking") + 1;
    expect(headerRow).toBeGreaterThan(0);
    app.input.emitData(`\x1b[<0;5;${headerRow}M`);
    screen = rows().join("\n");
    expect(screen).not.toContain("▾ thinking");
    expect(screen).toContain("▸ thinking · beta reasoning first line");
    expect(screen).toContain("› hi");
    expect(screen).not.toContain("second beta line");
    await app.quit();
  });

  it("disables mouse reporting and restores the terminal when painting crashes", async () => {
    const repo = makeRepo();
    writeJob(repo, makeJob(repo, "c002"));
    const input = new FakeInput(true);
    const writes: string[] = [];
    let crash = true;
    const io: WatchIO = {
      write: (s: string) => {
        if (crash && s.startsWith("\x1b[H")) {
          crash = false;
          throw new Error("paint failed");
        }
        writes.push(s);
      },
      isTTY: true,
      columns: 100,
      input,
      size: () => ({ columns: 100, rows: 24 }),
    };
    await expect(runWatchApp(repo, new JobManager(repo), io, {
      all: false, color: false, intervalMs: 1000,
    })).rejects.toThrow("paint failed");
    const out = writes.join("");
    expect(out).toContain("\x1b[?1000h\x1b[?1006h");
    expect(out).toContain("\x1b[?1000l\x1b[?1006l");
    expect(out).toContain("\x1b[?1049l");
    expect(input.raw).toEqual([true, false]);
    expect(input.listenerCount()).toBe(0);
  });

  it("redraws to the new size on resize", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "e001", { task: "a task long enough to wrap in a narrow terminal width" });
    writeJob(
      repo, job,
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "body text here" }] } }) + "\n",
    );
    const app = startApp(repo, new JobManager(repo), { size: { columns: 80, rows: 24 } });
    app.input.emitData("\r"); // open the selected helper
    expect(app.lastFrameText()).toContain("▌● e001");

    app.resize(20, 5);
    const lines = frameLinesOf(app.chunks[app.chunks.length - 1]);
    expect(lines).toHaveLength(5);
    for (const line of lines) {
      expect(displayWidth(visible(line))).toBeLessThanOrEqual(20);
    }
    const text = lines.map(visible).join("\n");
    expect(text).toContain("e001");
    expect(text).toContain("body text here");
    expect(text).toContain("› ");
    await app.quit();
  });

  it("never ticks: a queued job stays queued while watch runs", async () => {
    const repo = makeRepo();
    const queued = makeJob(repo, "cccc", {
      state: "queued",
      createdAt: new Date().toISOString(),
      startedAt: undefined,
      lastActivityAt: undefined,
    });
    writeJob(repo, queued);
    const mgr = new JobManager(repo);
    let ticked = false;
    let statusCalled = false;
    (mgr as unknown as Record<string, unknown>).tick = () => {
      ticked = true;
      throw new Error("tick must not be called");
    };
    (mgr as unknown as Record<string, unknown>).status = () => {
      statusCalled = true;
      throw new Error("status must not be called");
    };
    const app = startApp(repo, mgr, { intervalMs: 10 });
    app.input.emitData("\r"); // open the selected helper
    await sleep(60);
    expect(readJobState(repo, queued.id)).toBe("queued");
    expect(existsSync(queued.worktree)).toBe(false);
    expect(ticked).toBe(false);
    expect(statusCalled).toBe(false);
    await app.quit();
  });

  it("keeps the opened view when the job ages out, returning only when the record is gone", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "f001");
    writeJob(
      repo, job,
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "still here" }] } }) + "\n",
    );
    const app = startApp(repo, new JobManager(repo));
    app.input.emitData("\r"); // open the selected helper
    expect(app.lastFrameText()).toContain("still here");

    job.state = "done";
    job.endedAt = new Date(Date.now() - 11 * 60_000).toISOString();
    job.startedAt = new Date(Date.now() - 12 * 60_000).toISOString();
    writeFileSync(join(jobsDir(repo), job.id, "job.json"), JSON.stringify(job, null, 2) + "\n");
    app.resize(100, 24);
    expect(app.lastFrameText()).toContain("f001");
    expect(app.lastFrameText()).toContain("still here");

    rmSync(join(jobsDir(repo), job.id), { recursive: true, force: true });
    app.resize(100, 24);
    expect(app.lastFrameText()).toContain("Waiting for jobs");
    await app.quit();
  });

  it("drops the last aged-out job from the list once nothing keeps it", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "a9e0");
    writeJob(repo, job);
    const app = startApp(repo, new JobManager(repo));
    expect(app.lastFrameText()).toContain("▌● a9e0");

    job.state = "done";
    job.endedAt = new Date(Date.now() - 11 * 60_000).toISOString();
    job.startedAt = new Date(Date.now() - 12 * 60_000).toISOString();
    writeFileSync(join(jobsDir(repo), job.id, "job.json"), JSON.stringify(job, null, 2) + "\n");
    app.resize(100, 24);
    expect(app.lastFrameText()).toContain("Waiting for jobs");
    expect(app.lastFrameText()).not.toContain("a9e0");
    await app.quit();
  });

  it("keeps the last aged-out job while its helper is open, and drops it after esc", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "a9e1");
    writeJob(repo, job);
    const app = startApp(repo, new JobManager(repo));
    app.input.emitData("\r"); // open the selected helper
    expect(app.lastFrameText()).toContain("esc back");

    job.state = "done";
    job.endedAt = new Date(Date.now() - 11 * 60_000).toISOString();
    job.startedAt = new Date(Date.now() - 12 * 60_000).toISOString();
    writeFileSync(join(jobsDir(repo), job.id, "job.json"), JSON.stringify(job, null, 2) + "\n");
    app.resize(100, 24);
    expect(app.lastFrameText()).toContain("a9e1");
    expect(app.lastFrameText()).toContain("esc back");

    app.input.emitData("\x1b"); // back to the list
    app.resize(100, 24);
    expect(app.lastFrameText()).toContain("Waiting for jobs");
    expect(app.lastFrameText()).not.toContain("a9e1");
    await app.quit();
  });

  it("moves the selection to the next row when a selected visible job ages out", async () => {
    const repo = makeRepo();
    const old = makeJob(repo, "0ld0");
    old.state = "done";
    old.endedAt = new Date(Date.now() - 20 * 60_000).toISOString();
    old.startedAt = new Date(Date.now() - 21 * 60_000).toISOString();
    const a = makeJob(repo, "aaaa");
    const b = makeJob(repo, "bbbb");
    const c = makeJob(repo, "cccc");
    writeJob(repo, old); // hidden: finished long before the 10 minute window
    writeJob(repo, a);
    writeJob(repo, b);
    writeJob(repo, c);
    const app = startApp(repo, new JobManager(repo));
    expect(app.lastFrameText()).toContain("▌● aaaa");
    expect(app.lastFrameText()).not.toContain("0ld0");
    app.input.emitData("\x1b[B"); // select the middle visible row
    expect(app.lastFrameText()).toContain("▌● bbbb");

    b.state = "done";
    b.endedAt = new Date(Date.now() - 11 * 60_000).toISOString();
    b.startedAt = new Date(Date.now() - 12 * 60_000).toISOString();
    writeFileSync(join(jobsDir(repo), b.id, "job.json"), JSON.stringify(b, null, 2) + "\n");
    app.resize(100, 24);
    expect(app.lastFrameText()).toContain("▌● cccc");
    expect(app.lastFrameText()).not.toContain("✓ bbbb");
    await app.quit();
  });

  it("keeps an aged-out finished job that still holds an unsent draft", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "a9e4");
    writeJob(repo, job);
    const app = startApp(repo, new JobManager(repo));
    app.input.emitData("\r"); // open the selected helper
    app.input.emitData("unsent"); // typing in the open helper stores a draft
    app.input.emitData("\x1b"); // back to the list; the draft stays
    app.resize(100, 24);

    job.state = "done";
    job.endedAt = new Date(Date.now() - 11 * 60_000).toISOString();
    job.startedAt = new Date(Date.now() - 12 * 60_000).toISOString();
    writeFileSync(join(jobsDir(repo), job.id, "job.json"), JSON.stringify(job, null, 2) + "\n");
    app.resize(100, 24);
    expect(app.lastFrameText()).toContain("▌✓ a9e4");
    expect(app.lastFrameText()).not.toContain("Waiting for jobs");
    await app.quit();
  });

  it("turns a send that throws into a notice instead of crashing", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "f002");
    writeJob(repo, job);
    const fakeMgr = {
      listJobs: () => [job],
      message: () => Promise.reject(new Error("restart refused")),
      cancel: () => job,
      startIfFree: () => false,
      tick: () => { throw new Error("tick called"); },
      status: () => { throw new Error("status called"); },
    } as unknown as JobManager;
    const app = startApp(repo, fakeMgr);
    app.input.emitData("\r"); // open the selected helper
    app.input.emitData("hi");
    app.input.emitData("\r");
    await waitFor(() => app.lastFrameText().includes("restart refused"));
    expect(app.lastFrameText()).toContain("restart refused");
    await app.quit();
  });

  it("restores the terminal first, then waits for a pending send on quit", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "f003");
    writeJob(repo, job);
    let resolveMessage!: (r: MessageResult) => void;
    const calls: { id: string; from: string; text: string }[] = [];
    const fakeMgr = {
      listJobs: () => [job],
      message: (id: string, from: string, text: string) => {
        calls.push({ id, from, text });
        return new Promise<MessageResult>((resolve) => { resolveMessage = resolve; });
      },
      cancel: () => job,
      startIfFree: () => false,
      tick: () => { throw new Error("tick called"); },
      status: () => { throw new Error("status called"); },
    } as unknown as JobManager;
    const app = startApp(repo, fakeMgr);
    app.input.emitData("\r"); // open the selected helper
    app.input.emitData("hi");
    app.input.emitData("\r");
    expect(calls).toEqual([{ id: job.id, from: "user", text: "hi" }]);

    app.input.emitData("\x1b\x1b");
    await sleep(20);
    expect(app.done).toBe(false);
    const restoredAt = app.output().lastIndexOf("\x1b[?1049l");
    expect(restoredAt).toBeGreaterThanOrEqual(0);
    const afterRestore = visible(app.output().slice(restoredAt + "\x1b[?1049l".length));
    expect(afterRestore).toContain("waiting");
    expect(afterRestore).toContain("pending");

    resolveMessage({ ok: true, messageId: "m1", state: "running", delivery: "queued" });
    await app.promise;
    expect(app.done).toBe(true);
  });

  it("reports a send that finishes after quit as a plain line after restoring the terminal", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "d101", {
      state: "done",
      sessionId: "sess-1",
      endedAt: new Date().toISOString(),
    });
    mkdirSync(join(repo, ".harness", "worktrees"), { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", job.branch, job.worktree, "HEAD");
    writeJob(repo, job);
    writeFileSync(join(job.worktree, "scratch.txt"), "x\n");
    const lockPath = join(jobsDir(repo), ".merge.lock");
    writeFileSync(lockPath, String(process.pid));

    const app = startApp(repo, new JobManager(repo));
    app.input.emitData("\r"); // open the selected helper
    app.input.emitData("hi");
    app.input.emitData("\r");
    await sleep(20);
    app.input.emitData("\x1b\x1b");
    await sleep(20);
    rmSync(lockPath, { force: true });
    await app.promise;

    const out = app.output();
    const idx = out.lastIndexOf("\x1b[?1049l");
    expect(idx).toBeGreaterThanOrEqual(0);
    const afterRestore = visible(out.slice(idx + "\x1b[?1049l".length));
    expect(afterRestore).toContain(`message to ${job.id.slice(-4)}: `);
    expect(afterRestore).toContain("uncommitted changes");
  });

  it("retries startIfFree only for waiting_for_slot sends", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "d201", {
      state: "queued",
      startedAt: undefined,
      lastActivityAt: undefined,
    });

    let withTaskStarts = 0;
    const mgrWithTask = {
      listJobs: () => [job],
      message: async () => ({ ok: true, messageId: "m1", state: "queued", delivery: "with_task" }),
      cancel: () => job,
      startIfFree: () => { withTaskStarts++; return false; },
      tick: () => { throw new Error("tick called"); },
      status: () => { throw new Error("status called"); },
    } as unknown as JobManager;
    const appWithTask = startApp(repo, mgrWithTask, { intervalMs: 10 });
    appWithTask.input.emitData("\r"); // open the selected helper
    appWithTask.input.emitData("hi");
    appWithTask.input.emitData("\r");
    await sleep(50);
    expect(withTaskStarts).toBe(0);
    await appWithTask.quit();

    let slotStarts = 0;
    const mgrWaiting = {
      listJobs: () => [job],
      message: async () => ({ ok: true, messageId: "m2", state: "queued", delivery: "waiting_for_slot" }),
      cancel: () => job,
      startIfFree: () => { slotStarts++; return false; },
      tick: () => { throw new Error("tick called"); },
      status: () => { throw new Error("status called"); },
    } as unknown as JobManager;
    const appWaiting = startApp(repo, mgrWaiting, { intervalMs: 10 });
    appWaiting.input.emitData("\r"); // open the selected helper
    appWaiting.input.emitData("hi");
    appWaiting.input.emitData("\r");
    await waitFor(() => slotStarts > 0);
    expect(slotStarts).toBeGreaterThan(0);
    await appWaiting.quit();
  });
});

describe("watchCmd without interactive input", () => {
  it("prints the plain frame", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "a2f3");
    writeJob(repo, job);
    const chunks: string[] = [];
    const io: WatchIO = {
      write: (s: string) => { chunks.push(s); },
      isTTY: false,
      columns: 100,
      input: new FakeInput(false),
    };
    await watchCmd(repo, { interval: 10 }, io);
    expect(chunks).toHaveLength(1);
    const output = chunks[0];
    expect(output).toContain("a2f3");
    expect(output).not.toMatch(/\x1b\[/);
    expect(output.endsWith("\n")).toBe(true);
  });

  it("prints one plain frame when stdout is a TTY but stdin is missing or not a TTY", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "b4c5");
    writeJob(repo, job);
    for (const input of [undefined, new FakeInput(false)]) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 100);
      const chunks: string[] = [];
      try {
        const io: WatchIO = {
          write: (s: string) => { chunks.push(s); },
          isTTY: true,
          columns: 100,
          input,
          signal: controller.signal,
        };
        await watchCmd(repo, { interval: 10 }, io);
      } finally {
        clearTimeout(timer);
      }
      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toContain("b4c5");
      expect(chunks[0]).not.toMatch(/\x1b\[/);
      expect(chunks[0].endsWith("\n")).toBe(true);
    }
  });

  it("runs the interactive app when stdin and stdout are TTYs", async () => {
    const repo = makeRepo();
    const job = makeJob(repo, "c6d7");
    writeJob(repo, job);
    const input = new FakeInput(true);
    const chunks: string[] = [];
    const controller = new AbortController();
    const io: WatchIO = {
      write: (s: string) => {
        chunks.push(s);
        if (s.includes(CLEAR_BELOW)) controller.abort();
      },
      isTTY: true,
      columns: 100,
      input,
      signal: controller.signal,
    };
    await watchCmd(repo, { interval: 10 }, io);
    const output = chunks.join("");
    expect(output).toContain("\x1b[?1049h");
    expect(output).toContain("\x1b[?1049l");
    expect(input.raw).toEqual([true, false]);
  });
});
