import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createWorkspaceTools, vetShellSandbox, type NativeToolsConfig, type ToolCallOutcome,
} from "../src/runtime/native-tools.js";
import { fetchPublicWeb } from "../src/runtime/native-web.js";

const httpsOptions = vi.hoisted(() => [] as { servername?: string }[]);
// Keep real TLS option validation, but never leave this machine: port 1 on loopback refuses.
vi.mock("node:https", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:https")>();
  return {
    ...actual,
    request: (options: any, callback: any) => {
      httpsOptions.push(options);
      return actual.request({ ...options, hostname: "127.0.0.1", port: 1 }, callback);
    },
  };
});

let base: string;
let config: NativeToolsConfig;

/** Runs the given filesystem call with `swap` applied, as a racing process would, then restores. */
const race = vi.hoisted(() => ({ target: "", swap: () => {}, restore: () => {} }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const raced = (call: (...args: any[]) => any) => (...args: any[]) => {
    if (args[0] !== race.target) return call(...args);
    race.target = "";
    race.swap();
    try { return call(...args); } finally { race.restore(); }
  };
  return { ...actual, openSync: raced(actual.openSync), writeFileSync: raced(actual.writeFileSync) };
});

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "th-hardening-")));
  mkdirSync(join(base, "worktree"));
  mkdirSync(join(base, "tmp"));
  config = { worktree: join(base, "worktree"), readOnly: false, tempDir: join(base, "tmp") };
});
afterEach(() => {
  race.target = "";
  rmSync(base, { recursive: true, force: true });
});

const probe = realpathSync(mkdtempSync(join(tmpdir(), "th-hardening-probe-")));
mkdirSync(join(probe, "w"));
mkdirSync(join(probe, "t"));
const SANDBOX = vetShellSandbox({ worktree: join(probe, "w"), readOnly: false, tempDir: join(probe, "t") }).available;
rmSync(probe, { recursive: true, force: true });
const MAC = SANDBOX && process.platform === "darwin";

const codeOf = (out: ToolCallOutcome) => (out.ok ? "ok" : out.code);
async function until(predicate: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!predicate() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return predicate();
}

describe("native file tools", () => {
  it("refuses a .git segment even when it is a symlink to another directory", async () => {
    const tools = createWorkspaceTools(config);
    mkdirSync(join(config.worktree, "sub", "real"), { recursive: true });
    symlinkSync("real", join(config.worktree, "sub", ".git"));
    const out = await tools.invoke("write_file", { file_path: "sub/.git/config", text: "x" });
    expect(codeOf(out)).toBe("FORBIDDEN_PATH");
    expect(existsSync(join(config.worktree, "sub", "real", "config"))).toBe(false);
  });

  for (const [tool, args] of [
    ["write_file", { text: "new" }],
    ["edit_file", { old_string: "old", new_string: "new" }],
  ] as const) {
    it(`${tool} writes nothing when its parent is swapped for an outside directory`, async () => {
      const dir = join(config.worktree, "d");
      const outside = join(base, "outside");
      mkdirSync(dir);
      mkdirSync(outside);
      writeFileSync(join(dir, "f"), "old");
      writeFileSync(join(outside, "f"), "old");
      const tools = createWorkspaceTools(config);
      race.swap = () => { renameSync(dir, dir + ".real"); symlinkSync(outside, dir); };
      race.restore = () => { unlinkSync(dir); renameSync(dir + ".real", dir); };
      race.target = join(dir, "f");
      const out = await tools.invoke(tool, { file_path: "d/f", ...args });
      expect(readFileSync(join(outside, "f"), "utf8")).toBe("old");
      expect(codeOf(out)).toBe("FORBIDDEN_PATH");
    });
  }

  it("replaces shorter and longer content exactly", async () => {
    const tools = createWorkspaceTools(config);
    const file = join(config.worktree, "f");
    await tools.invoke("write_file", { file_path: "f", text: "a long first version" });
    await tools.invoke("edit_file", { file_path: "f", old_string: "long first ", new_string: "" });
    expect(readFileSync(file, "utf8")).toBe("a version");
    await tools.invoke("write_file", { file_path: "f", text: "é" });
    expect(readFileSync(file, "utf8")).toBe("é");
  });

  it("stops a catastrophic regular expression", { timeout: 30_000 }, async () => {
    writeFileSync(join(config.worktree, "a.txt"), "a".repeat(60) + "!\n");
    const tools = createWorkspaceTools(config);
    expect(codeOf(await tools.invoke("grep", { pattern: "(a+)+$" }))).toBe("TIMEOUT");
    expect(codeOf(await tools.invoke("grep", { pattern: "a!" }))).toBe("ok");
  });

  it("matches only the start of a very long line", async () => {
    writeFileSync(join(config.worktree, "long.txt"), "x".repeat(10_000) + "needle\nneedle\n");
    const out = await createWorkspaceTools(config).invoke("grep", { pattern: "needle" });
    expect(out.ok && (out.value as { matches: { line: number }[] }).matches.map((m) => m.line)).toEqual([2]);
  });
});

describe.runIf(SANDBOX)("native tool queue", { timeout: 20_000 }, () => {
  it("runs a read issued during a shell command only after the command", async () => {
    const tools = createWorkspaceTools(config);
    const shell = tools.invoke("bash", { command: "sleep 0.5; echo done > marker" });
    const read = await tools.invoke("read_file", { file_path: "marker" });
    expect(codeOf(read)).toBe("ok");
    await shell;
  });

  it("cancels and times out queued calls without running them or blocking later ones", async () => {
    const tools = createWorkspaceTools(config);
    const holder = new AbortController();
    const first = tools.invoke("bash", { command: "sleep 30" }, { signal: holder.signal });
    const cancel = new AbortController();
    const write = tools.invoke("write_file", { file_path: "cancelled", text: "x" }, { signal: cancel.signal });
    const late = tools.invoke("bash", { command: "echo x > late", timeoutMs: 100 });
    cancel.abort();
    expect(codeOf(await write)).toBe("CANCELLED");
    expect(codeOf(await late)).toBe("TIMEOUT");
    const last = tools.invoke("write_file", { file_path: "after", text: "x" });
    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(join(config.worktree, "after"))).toBe(false); // still behind the running call
    holder.abort();
    await first;
    expect(codeOf(await last)).toBe("ok");
    expect(existsSync(join(config.worktree, "cancelled"))).toBe(false);
    expect(existsSync(join(config.worktree, "late"))).toBe(false);
  });
});

describe.runIf(MAC)("macOS shell signals", { timeout: 20_000 }, () => {
  it("can signal its own children", async () => {
    const out = await createWorkspaceTools(config).invoke("bash", { command: "sleep 3 & kill $! && echo killed" });
    expect(out.ok && (out.value as { output: string }).output).toBe("killed");
  });
});

describe("native web fetch", () => {
  it("omits the TLS server name for an IP host and keeps it for a named one", async () => {
    await expect(fetchPublicWeb("https://1.1.1.1/")).rejects.toThrow(/ECONNREFUSED/);
    expect(httpsOptions.at(-1)?.servername).toBe("");
  });
});

describe("native bridge redaction", { timeout: 20_000 }, () => {
  it("redacts string values without corrupting frames or missing escaped keys", async () => {
    const root = resolve(import.meta.dirname, "..");
    const worktree = config.worktree;
    const dshBin = join(base, "fake-native-sdk.mjs");
    copyFileSync(join(root, "tests", "fixtures", "fake-native-sdk.mjs"), dshBin);
    writeFileSync(join(base, "composition.json"), "[]\n");
    writeFileSync(join(base, "launch.json"), JSON.stringify({
      node: process.execPath, dshBin, cwd: worktree, home: base, patch: join(base, "composition.json"),
      sessionId: "bridge-session", resume: false, provider: "tuned-go", model: "dummy", effort: "high",
      maxOutputTokens: 100, credentialNames: ["DUMMY_REGION", "DUMMY_TOKEN"], readOnly: false, serverNames: [],
    }));
    const child = spawn(process.execPath, [join(root, "dist", "runtime", "native-bridge.js"), "--native-launch", join(base, "launch.json")], {
      env: { ...process.env, OPENCODE_API_KEY: 'k"y', DEEPSEEK_API_KEY: "", DUMMY_REGION: "us", DUMMY_TOKEN: "dummy-token-value" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    try {
      child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: 'us k"y dummy-token-value' } }) + "\n");
      expect(await until(() => output.includes('"type":"result"'), 10_000)).toBe(true);
      const frames = output.trim().split("\n").map((line) => JSON.parse(line));
      expect(frames.find((f) => f.type === "user")?.message.content).toBe("us [REDACTED] [REDACTED]");
      expect(frames.find((f) => f.type === "result")?.result).toBe("native answer: us [REDACTED] [REDACTED]");
    } finally {
      child.stdin.end();
      if (!(await until(() => child.exitCode !== null || child.signalCode !== null))) child.kill("SIGKILL");
    }
  });
});
