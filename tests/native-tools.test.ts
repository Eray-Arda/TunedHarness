import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HarnessError } from "../src/errors.js";
import {
  buildDarwinSandboxProfile,
  buildLinuxBwrapArgs,
  buildShellEnv,
  buildShellSandboxPlan,
  checkShellCommand,
  createWorkspaceToolServer,
  createWorkspaceTools,
  detectShellSandbox,
  loadNativeToolsConfig,
  runShellProcess,
  validateNativeToolsConfig,
  vetShellSandbox,
  type NativeToolsConfig,
  type WorkspaceTools,
} from "../src/runtime/native-tools.js";

// Probe the real OS sandbox once at collection time so native-sandbox tests run only where available
// (nested sandbox-exec/bwrap is unavailable in some CI sandboxes; those tests are skipped there).
const probeBase = realpathSync(mkdtempSync(join(tmpdir(), "th-native-probe-")));
const probeWorktree = join(probeBase, "worktree");
const probeTemp = join(probeBase, "tmp");
mkdirSync(probeWorktree);
mkdirSync(probeTemp);
const probeVetting = vetShellSandbox({ worktree: probeWorktree, readOnly: false, tempDir: probeTemp });
const HAS_NATIVE_SANDBOX = probeVetting.available;
afterAll(() => {
  rmSync(probeBase, { recursive: true, force: true });
});

let roots: string[] = [];
let base: string;
let worktree: string;
let tempDir: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "th-native-")));
  roots.push(base);
  worktree = join(base, "worktree");
  tempDir = join(base, "tmp");
  mkdirSync(worktree);
  mkdirSync(tempDir);
});

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function cfg(extra: Partial<NativeToolsConfig> = {}): NativeToolsConfig {
  return { worktree, readOnly: false, tempDir, ...extra };
}

function shq(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

async function ok<T = any>(tools: WorkspaceTools, name: string, args: Record<string, unknown>): Promise<T> {
  const out = await tools.invoke(name, args);
  if (!out.ok) throw new Error(`expected ${name} to succeed, got ${out.code}: ${out.error}`);
  return out.value as T;
}

async function errCode(
  tools: WorkspaceTools,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const out = await tools.invoke(name, args);
  expect(out.ok).toBe(false);
  return out.ok ? "" : out.code;
}

function expectHarnessError(fn: () => unknown, code: string): HarnessError {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(HarnessError);
  expect((caught as HarnessError).code).toBe(code);
  return caught as HarnessError;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return predicate();
}

async function waitDead(pid: number): Promise<void> {
  const dead = await waitFor(() => !isAlive(pid), 3000);
  if (!dead) {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
  expect(dead).toBe(true);
}

type RawToolServer = {
  child: ReturnType<typeof spawn>;
  request: (method: string, params: unknown) => Promise<any>;
  notify: (method: string, params: unknown) => void;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
};

function startRawToolServer(configFile: string, cwd: string): RawToolServer {
  const distServer = resolve(import.meta.dirname, "..", "dist", "runtime", "native-tool-server.js");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  const child = spawn(process.execPath, [distServer, configFile], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let nextId = 1;
  const pending = new Map<number, { resolve: (msg: any) => void; reject: (e: Error) => void }>();
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl === -1) break;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof msg.id === "number") {
        const waiter = pending.get(msg.id);
        if (waiter) {
          pending.delete(msg.id);
          waiter.resolve(msg);
        }
      }
    }
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.on("exit", (code, signal) => {
      for (const waiter of pending.values()) waiter.reject(new Error("server exited"));
      pending.clear();
      resolveExit({ code, signal });
    });
  });
  const request = (method: string, params: unknown): Promise<any> => {
    const id = nextId++;
    return new Promise((resolveReq, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timed out waiting for ${method}`));
      }, 10_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolveReq(msg);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };
  const notify = (method: string, params: unknown): void => {
    child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  };
  return { child, request, notify, exited };
}

async function connectRawToolServer(configFile: string, cwd: string): Promise<RawToolServer> {
  const srv = startRawToolServer(configFile, cwd);
  const init = await srv.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "native-tools-test", version: "0" },
  });
  expect(init.error).toBeUndefined();
  srv.notify("notifications/initialized", {});
  return srv;
}

async function waitServerExit(srv: RawToolServer): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolveExit, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not exit in time")), 3000);
    srv.exited.then(
      (result) => {
        clearTimeout(timer);
        resolveExit(result);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

describe("native tool config", () => {
  it("validates and canonicalizes the config shape", () => {
    const git = join(base, "git-common");
    mkdirSync(git);
    const parsed = validateNativeToolsConfig({ worktree, readOnly: true, tempDir, gitCommonDir: git });
    expect(parsed).toEqual({
      worktree: realpathSync(worktree),
      readOnly: true,
      tempDir: realpathSync(tempDir),
      gitCommonDir: realpathSync(git),
    });
    const file = join(base, "config.json");
    writeFileSync(file, JSON.stringify(parsed), { mode: 0o600 });
    expect(loadNativeToolsConfig(file)).toEqual(parsed);
  });

  it("rejects unsupported allowlists explicitly", () => {
    for (const field of ["allowedDomains", "networkAllowlist", "allowNetwork", "allowedHosts"]) {
      for (const value of [["example.com"], []]) {
        const err = expectHarnessError(
          () => validateNativeToolsConfig({ ...cfg(), [field]: value }),
          "UNSUPPORTED_ALLOWLIST",
        );
        expect(err.message).toMatch(/not supported|unavailable/i);
      }
    }
  });

  it("rejects unknown fields, bad types, missing paths and overlapping roots", () => {
    expectHarnessError(() => validateNativeToolsConfig({ ...cfg(), root: "/etc" }), "BAD_CONFIG");
    expectHarnessError(() => validateNativeToolsConfig({ worktree, tempDir, readOnly: "yes" }), "BAD_CONFIG");
    expectHarnessError(() => validateNativeToolsConfig({ worktree, tempDir }), "BAD_CONFIG");
    expectHarnessError(() => validateNativeToolsConfig({ ...cfg(), tempDir: join(base, "missing") }), "BAD_CONFIG");
    expectHarnessError(
      () => validateNativeToolsConfig({ ...cfg(), worktree: join(worktree, "file.txt") }),
      "BAD_CONFIG",
    );
    expectHarnessError(
      () => validateNativeToolsConfig({ ...cfg(), tempDir: join(worktree, "scratch") }),
      "BAD_CONFIG",
    );
    expectHarnessError(
      () => validateNativeToolsConfig({ ...cfg(), tempDir: base }),
      "BAD_CONFIG",
    );
    const git = join(worktree, ".git");
    mkdirSync(git);
    expectHarnessError(
      () => validateNativeToolsConfig({ ...cfg(), worktree: git, gitCommonDir: git }),
      "BAD_CONFIG",
    );
    writeFileSync(join(worktree, "file.txt"), "x");
    expectHarnessError(
      () => validateNativeToolsConfig({ ...cfg(), gitCommonDir: join(base, "nope") }),
      "BAD_CONFIG",
    );
  });

  it("rejects malformed config files and CLI-style config arguments", () => {
    const badJson = join(base, "bad.json");
    writeFileSync(badJson, "{not json");
    expectHarnessError(() => loadNativeToolsConfig(badJson), "BAD_CONFIG");
    expectHarnessError(() => loadNativeToolsConfig(join(base, "missing.json")), "CONFIG_UNREADABLE");
    expectHarnessError(() => loadNativeToolsConfig(""), "BAD_CONFIG");
    expectHarnessError(() => loadNativeToolsConfig(worktree), "BAD_CONFIG");
  });
});

describe("workspace file tools", () => {
  it("reads files with offset/limit and reports metadata", async () => {
    writeFileSync(join(worktree, "notes.txt"), "one\ntwo\nthree\n");
    const tools = createWorkspaceTools(cfg());
    const all = await ok(tools, "read_file", { file_path: "notes.txt" });
    expect(all).toMatchObject({ path: "notes.txt", content: "one\ntwo\nthree", totalLines: 3, returnedLines: 3, truncated: false, offset: 0 });
    const page = await ok(tools, "read_file", { file_path: "notes.txt", offset: 1, limit: 1 });
    expect(page).toMatchObject({ content: "two", returnedLines: 1, totalLines: 3, truncated: true });
    const abs = await ok(tools, "read_file", { file_path: join(worktree, "notes.txt") });
    expect(abs.content).toBe("one\ntwo\nthree");
    expect(await errCode(tools, "read_file", { file_path: "missing.txt" })).toBe("NOT_FOUND");
    mkdirSync(join(worktree, "dir"));
    expect(await errCode(tools, "read_file", { file_path: "dir" })).toBe("BAD_ARGUMENT");
    expect(await errCode(tools, "read_file", {})).toBe("BAD_ARGUMENT");
    expect(await errCode(tools, "read_file", { file_path: "notes.txt", root: "/" })).toBe("BAD_ARGUMENT");
    expect(await errCode(tools, "read_file", { file_path: "notes.txt", offset: -1 })).toBe("BAD_ARGUMENT");
    expect(await errCode(tools, "unknown_tool", {})).toBe("UNKNOWN_TOOL");
  });

  it("confines reads across .., absolute paths, tilde paths and symlinks", async () => {
    const outsideDir = join(base, "outside");
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, "secret.txt"), "OUTSIDE-SECRET");
    writeFileSync(join(worktree, "inside.txt"), "INSIDE");
    symlinkSync(join(outsideDir, "secret.txt"), join(worktree, "link-file"));
    symlinkSync(outsideDir, join(worktree, "link-dir"));
    symlinkSync(join(outsideDir, "missing.txt"), join(worktree, "dangling"));
    symlinkSync(join(worktree, "loop-b"), join(worktree, "loop-a"));
    symlinkSync(join(worktree, "loop-a"), join(worktree, "loop-b"));
    symlinkSync(join(worktree, "inside.txt"), join(worktree, "alias-inside.txt"));

    const tools = createWorkspaceTools(cfg());
    expect((await ok(tools, "read_file", { file_path: "alias-inside.txt" })).content).toBe("INSIDE");
    for (const p of [
      join(outsideDir, "secret.txt"),
      "../outside/secret.txt",
      "link-file",
      "link-dir/secret.txt",
      "dangling",
      "loop-a",
      "~/inside.txt",
      "~",
    ]) {
      expect(await errCode(tools, "read_file", { file_path: p })).toBe("FORBIDDEN_PATH");
    }
  });

  it("writes and edits files inside the workspace only", async () => {
    const tools = createWorkspaceTools(cfg());
    const written = await ok(tools, "write_file", { file_path: "sub/dir/new.txt", text: "hello world\nhello\n" });
    expect(written).toMatchObject({ path: "sub/dir/new.txt", created: true, bytes: 18 });
    expect(readFileSync(join(worktree, "sub/dir/new.txt"), "utf8")).toBe("hello world\nhello\n");
    const rewritten = await ok(tools, "write_file", { file_path: "sub/dir/new.txt", text: "hello world\nhello\n" });
    expect(rewritten.created).toBe(false);

    const edited = await ok(tools, "edit_file", {
      file_path: "sub/dir/new.txt",
      old_string: "world",
      new_string: "there",
    });
    expect(edited).toMatchObject({ path: "sub/dir/new.txt", replacements: 1, changed: true });
    expect(readFileSync(join(worktree, "sub/dir/new.txt"), "utf8")).toBe("hello there\nhello\n");

    expect(
      await errCode(tools, "edit_file", { file_path: "sub/dir/new.txt", old_string: "nope", new_string: "x" }),
    ).toBe("NOT_FOUND");
    writeFileSync(join(worktree, "dup.txt"), "x x");
    expect(
      await errCode(tools, "edit_file", { file_path: "dup.txt", old_string: "x", new_string: "y" }),
    ).toBe("CONFLICT");
    expect(readFileSync(join(worktree, "dup.txt"), "utf8")).toBe("x x");
    expect(
      await errCode(tools, "edit_file", { file_path: "dup.txt", old_string: "", new_string: "y" }),
    ).toBe("BAD_ARGUMENT");

    const outsideDir = join(base, "outside");
    mkdirSync(outsideDir);
    symlinkSync(outsideDir, join(worktree, "link-out"));
    expect(
      await errCode(tools, "write_file", { file_path: "link-out/escape.txt", text: "no" }),
    ).toBe("FORBIDDEN_PATH");
    expect(existsSync(join(outsideDir, "escape.txt"))).toBe(false);
    expect(
      await errCode(tools, "write_file", { file_path: "../escape.txt", text: "no" }),
    ).toBe("FORBIDDEN_PATH");
    expect(
      await errCode(tools, "edit_file", { file_path: "link-out/escape.txt", old_string: "a", new_string: "b" }),
    ).toBe("FORBIDDEN_PATH");
    mkdirSync(join(worktree, "dir"));
    expect(await errCode(tools, "write_file", { file_path: "dir", text: "no" })).toBe("BAD_ARGUMENT");

    writeFileSync(join(worktree, "real.txt"), "old");
    symlinkSync(join(worktree, "real.txt"), join(worktree, "sym.txt"));
    await ok(tools, "edit_file", { file_path: "sym.txt", old_string: "old", new_string: "new" });
    expect(readFileSync(join(worktree, "real.txt"), "utf8")).toBe("new");
  });

  it("never writes Git metadata and keeps shared git admin read-only", async () => {
    writeFileSync(join(worktree, ".git"), "gitdir: elsewhere\n");
    writeFileSync(join(worktree, "file.txt"), "content");
    const tools = createWorkspaceTools(cfg());
    expect(await errCode(tools, "write_file", { file_path: ".git", text: "x" })).toBe("FORBIDDEN_PATH");
    expect(readFileSync(join(worktree, ".git"), "utf8")).toBe("gitdir: elsewhere\n");
    mkdirSync(join(worktree, "sub", ".git"), { recursive: true });
    writeFileSync(join(worktree, "sub", ".git", "config"), "orig");
    expect(
      await errCode(tools, "write_file", { file_path: "sub/.git/config", text: "changed" }),
    ).toBe("FORBIDDEN_PATH");
    expect(
      await errCode(tools, "edit_file", { file_path: "sub/.git/config", old_string: "orig", new_string: "new" }),
    ).toBe("FORBIDDEN_PATH");
    expect(readFileSync(join(worktree, "sub", ".git", "config"), "utf8")).toBe("orig");

    const admin = join(worktree, "git-admin");
    mkdirSync(admin);
    writeFileSync(join(admin, "HEAD"), "ref: refs/heads/main\n");
    const withGit = createWorkspaceTools(cfg({ gitCommonDir: admin }));
    expect(
      await errCode(withGit, "write_file", { file_path: "git-admin/HEAD", text: "evil" }),
    ).toBe("FORBIDDEN_PATH");
    const written = await ok(withGit, "write_file", { file_path: "file.txt", text: "ok" });
    expect(written).toMatchObject({ path: "file.txt", created: false });
    expect(readFileSync(join(worktree, "file.txt"), "utf8")).toBe("ok");
  });

  it("rejects case-insensitive Git metadata aliases, including existing-path spellings", async () => {
    mkdirSync(join(worktree, ".git"), { recursive: true });
    writeFileSync(join(worktree, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(worktree, "sub", ".git"), { recursive: true });
    writeFileSync(join(worktree, "sub", ".git", "config"), "orig");
    mkdirSync(join(worktree, "nested", ".GiT"), { recursive: true });
    writeFileSync(join(worktree, "nested", ".GiT", "leak.txt"), "needle in git alias");

    const tools = createWorkspaceTools(cfg());
    for (const p of [".GIT/HEAD", ".Git/HEAD", "sub/.GIT/config", "sub/.git/config", ".GIT/new-file"]) {
      expect(await errCode(tools, "write_file", { file_path: p, text: "evil" }), p).toBe("FORBIDDEN_PATH");
    }
    expect(
      await errCode(tools, "edit_file", { file_path: ".GIT/HEAD", old_string: "main", new_string: "evil" }),
    ).toBe("FORBIDDEN_PATH");
    expect(
      await errCode(tools, "edit_file", { file_path: "sub/.Git/config", old_string: "orig", new_string: "evil" }),
    ).toBe("FORBIDDEN_PATH");
    expect(readFileSync(join(worktree, ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    expect(readFileSync(join(worktree, "sub", ".git", "config"), "utf8")).toBe("orig");

    const grepped = await ok(tools, "grep", { pattern: "needle in git alias" });
    expect(grepped.matches).toEqual([]);
    const globbed = await ok(tools, "glob", { pattern: "**/*.txt" });
    expect(globbed.matches).not.toContain("nested/.GiT/leak.txt");
  });

  it("rejects writing or editing through hard-link aliases", async () => {
    const outsideFile = join(base, "outside-target.txt");
    writeFileSync(outsideFile, "outside-original");
    linkSync(outsideFile, join(worktree, "outside-alias.txt"));
    writeFileSync(join(worktree, "inside.txt"), "inside-original");
    linkSync(join(worktree, "inside.txt"), join(worktree, "inside-alias.txt"));

    const tools = createWorkspaceTools(cfg());
    expect(
      await errCode(tools, "write_file", { file_path: "outside-alias.txt", text: "changed" }),
    ).toBe("FORBIDDEN_PATH");
    expect(
      await errCode(tools, "edit_file", {
        file_path: "outside-alias.txt",
        old_string: "outside-original",
        new_string: "changed",
      }),
    ).toBe("FORBIDDEN_PATH");
    expect(
      await errCode(tools, "write_file", { file_path: "inside-alias.txt", text: "changed" }),
    ).toBe("FORBIDDEN_PATH");
    expect(
      await errCode(tools, "edit_file", {
        file_path: "inside-alias.txt",
        old_string: "inside-original",
        new_string: "changed",
      }),
    ).toBe("FORBIDDEN_PATH");
    expect(readFileSync(outsideFile, "utf8")).toBe("outside-original");
    expect(readFileSync(join(worktree, "inside.txt"), "utf8")).toBe("inside-original");
  });

  it("omits write/edit tools and refuses mutations for readOnly roles", async () => {
    writeFileSync(join(worktree, "file.txt"), "original");
    const tools = createWorkspaceTools(cfg({ readOnly: true }));
    expect(tools.readOnly).toBe(true);
    expect(tools.toolNames).toContain("read_file");
    expect(tools.toolNames).toContain("glob");
    expect(tools.toolNames).toContain("grep");
    expect(tools.toolNames).not.toContain("write_file");
    expect(tools.toolNames).not.toContain("edit_file");
    expect(await errCode(tools, "write_file", { file_path: "file.txt", text: "changed" })).toBe("READ_ONLY");
    expect(
      await errCode(tools, "edit_file", { file_path: "file.txt", old_string: "original", new_string: "changed" }),
    ).toBe("READ_ONLY");
    expect(readFileSync(join(worktree, "file.txt"), "utf8")).toBe("original");
  });
});

describe("workspace search tools", () => {
  it("globs files inside the workspace and refuses escaping patterns", async () => {
    mkdirSync(join(worktree, "src", "nested"), { recursive: true });
    mkdirSync(join(worktree, "docs"), { recursive: true });
    mkdirSync(join(worktree, ".hidden"), { recursive: true });
    writeFileSync(join(worktree, "root.ts"), "root");
    writeFileSync(join(worktree, "src", "a.ts"), "a");
    writeFileSync(join(worktree, "src", "b.js"), "b");
    writeFileSync(join(worktree, "src", "nested", "c.ts"), "c");
    writeFileSync(join(worktree, "docs", "readme.md"), "doc");
    writeFileSync(join(worktree, ".hidden", "secret.ts"), "hidden");
    const outsideDir = join(base, "outside");
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, "leak.ts"), "leak");
    symlinkSync(outsideDir, join(worktree, "extlink"));

    const tools = createWorkspaceTools(cfg());
    const allTs = await ok(tools, "glob", { pattern: "**/*.ts" });
    expect(allTs.matches).toEqual(["root.ts", "src/a.ts", "src/nested/c.ts"]);
    expect(allTs.matches.join("\n")).not.toContain("extlink");
    expect(allTs.matches.join("\n")).not.toContain(".hidden");
    const topTs = await ok(tools, "glob", { pattern: "src/*.ts" });
    expect(topTs.matches).toEqual(["src/a.ts"]);
    const nested = await ok(tools, "glob", { pattern: "src/**/*.ts" });
    expect(nested.matches).toEqual(["src/a.ts", "src/nested/c.ts"]);
    const md = await ok(tools, "glob", { pattern: "*.md" });
    expect(md.matches).toEqual([]);
    const explicitHidden = await ok(tools, "glob", { pattern: ".hidden/*.ts" });
    expect(explicitHidden.matches).toEqual([".hidden/secret.ts"]);

    for (const pattern of ["../*.ts", "/etc/*", "~/*", "src/../*.ts", ""]) {
      const out = await tools.invoke("glob", { pattern });
      expect(out.ok).toBe(false);
    }
    expect(await errCode(tools, "glob", { pattern: "~/*" })).toBe("FORBIDDEN_PATH");
  });

  it("greps files with regex, line numbers, path scoping and confinement", async () => {
    mkdirSync(join(worktree, "src"), { recursive: true });
    mkdirSync(join(worktree, ".git"), { recursive: true });
    writeFileSync(join(worktree, "src", "a.ts"), "alpha\nneedle here\nbeta needle\n");
    writeFileSync(join(worktree, "src", "b.ts"), "nothing\n");
    writeFileSync(join(worktree, "root.txt"), "needle at root\n");
    writeFileSync(join(worktree, ".git", "secret.ts"), "needle in git\n");
    writeFileSync(join(worktree, "binary.dat"), Buffer.from([0, 110, 101, 101, 100, 108, 101]));
    const outsideDir = join(base, "outside");
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, "leak.ts"), "needle outside\n");
    symlinkSync(outsideDir, join(worktree, "extlink"));

    const tools = createWorkspaceTools(cfg());
    const all = await ok(tools, "grep", { pattern: "needle" });
    expect(all.matches).toContainEqual({ file: "src/a.ts", line: 2, text: "needle here" });
    expect(all.matches).toContainEqual({ file: "src/a.ts", line: 3, text: "beta needle" });
    expect(all.matches).toContainEqual({ file: "root.txt", line: 1, text: "needle at root" });
    expect(all.matches.map((m: any) => m.file)).not.toContain(".git/secret.ts");
    expect(all.matches.map((m: any) => m.file)).not.toContain("binary.dat");
    expect(all.matches.map((m: any) => m.file).join("\n")).not.toContain("extlink");
    expect(all.matches.map((m: any) => m.file).join("\n")).not.toContain("outside");

    const scoped = await ok(tools, "grep", { pattern: "needle", path: "src/a.ts" });
    expect(scoped.matches.map((m: any) => m.line)).toEqual([2, 3]);
    const dirScoped = await ok(tools, "grep", { pattern: "needle", path: "src" });
    expect(dirScoped.matches.every((m: any) => m.file.startsWith("src/"))).toBe(true);
    const regex = await ok(tools, "grep", { pattern: "^beta \\w+$" });
    expect(regex.matches).toContainEqual({ file: "src/a.ts", line: 3, text: "beta needle" });

    expect(await errCode(tools, "grep", { pattern: "[" })).toBe("BAD_ARGUMENT");
    expect(await errCode(tools, "grep", { pattern: "needle", path: ".." })).toBe("FORBIDDEN_PATH");
    expect(await errCode(tools, "grep", { pattern: "needle", path: outsideDir })).toBe("FORBIDDEN_PATH");
    expect(await errCode(tools, "grep", { pattern: "needle", path: "extlink/leak.ts" })).toBe("FORBIDDEN_PATH");
  });
});

describe("shell sandbox policy and plan builders", () => {
  it("builds a macOS seatbelt profile with network denied and confined read/write roots", () => {
    const admin = join(base, "git-common");
    mkdirSync(admin);
    const writable = buildDarwinSandboxProfile(cfg({ gitCommonDir: admin }));
    expect(writable).toContain("(version 1)");
    expect(writable).toContain("(deny default)");
    expect(writable).not.toContain("(allow default)");
    expect(writable).toContain("(deny network-outbound)");
    expect(writable).toContain("(deny network-inbound)");
    expect(writable).toContain("(deny network-bind)");
    expect(writable).toContain(`(subpath "${worktree}")`);
    expect(writable).toContain(`(subpath "${tempDir}")`);
    expect(writable).toContain(`(subpath "${admin}")`);
    expect(writable).toContain(`(deny file-write* (subpath "${admin}")`);
    expect(writable).toContain(`(deny file-write* (subpath "${join(worktree, ".git")}")`);
    expect(writable).toContain("(deny file-link)");
    expect(writable).not.toContain("(allow file-link");
    expect(
      writable.split("\n").filter((line) => line.startsWith("(allow file-write*") && line.includes(`"${worktree}"`)),
    ).toHaveLength(1);
    expect(writable).not.toContain(`(subpath "${base}")`);
    if (!worktree.startsWith(homedir() + "/")) expect(writable).not.toContain(`(subpath "${homedir()}")`);

    const readOnly = buildDarwinSandboxProfile(cfg({ readOnly: true, gitCommonDir: admin }));
    expect(
      readOnly.split("\n").filter((line) => line.startsWith("(allow file-write*") && line.includes(`"${worktree}"`)),
    ).toHaveLength(0);
    expect(
      readOnly.split("\n").some((line) => line.startsWith("(allow file-read*") && line.includes(`"${worktree}"`)),
    ).toBe(true);
    expect(readOnly).toContain(`(deny file-write* (subpath "${join(worktree, ".git")}")`);
  });

  it("builds bwrap arguments without mounting HOME, with confined rw mounts and read-only git admin", () => {
    const admin = join(base, "git-common");
    mkdirSync(admin);
    writeFileSync(join(worktree, ".git"), "gitdir: elsewhere\n");
    const args = buildLinuxBwrapArgs(cfg({ gitCommonDir: admin }), "echo hi");
    expect(args).toContain("--die-with-parent");
    expect(args).toContain("--unshare-net");
    expect(args).toContain("--unshare-pid");
    expect(args.slice(args.indexOf("--proc"), args.indexOf("--proc") + 2)).toEqual(["--proc", "/proc"]);
    expect(args).toContain("--dev");
    expect(args).toContain("--remount-ro");
    expect(args.join(" ")).not.toContain("--ro-bind / /");
    expect(args).not.toContain(homedir());
    expect(args.join(" ")).not.toContain(`--bind ${base} ${base}`);
    expect(args.join(" ")).not.toContain(`--ro-bind ${base} ${base}`);
    const usrIndex = args.findIndex((a, i) => a === "--ro-bind" && args[i + 1] === "/usr" && args[i + 2] === "/usr");
    expect(usrIndex).toBeGreaterThan(-1);

    const wtBind = args.findIndex(
      (a, i) => a === "--bind" && args[i + 1] === worktree && args[i + 2] === worktree,
    );
    expect(wtBind).toBeGreaterThan(-1);
    const tempBind = args.findIndex(
      (a, i) => a === "--bind" && args[i + 1] === tempDir && args[i + 2] === tempDir,
    );
    expect(tempBind).toBeGreaterThan(-1);
    const gitBind = args.findIndex(
      (a, i) => a === "--ro-bind" && args[i + 1] === admin && args[i + 2] === admin,
    );
    expect(gitBind).toBeGreaterThan(wtBind);
    const gitFile = join(worktree, ".git");
    const dotGitBind = args.findIndex(
      (a, i) => a === "--ro-bind" && args[i + 1] === gitFile && args[i + 2] === gitFile,
    );
    expect(dotGitBind).toBeGreaterThan(wtBind);
    expect(args.slice(-6)).toEqual(["--chdir", worktree, "--", "/bin/sh", "-c", "echo hi"]);

    const roArgs = buildLinuxBwrapArgs(cfg({ readOnly: true }), "true");
    expect(roArgs.findIndex((a, i) => a === "--ro-bind" && roArgs[i + 1] === worktree && roArgs[i + 2] === worktree)).toBeGreaterThan(-1);
    expect(roArgs.findIndex((a, i) => a === "--bind" && roArgs[i + 1] === worktree && roArgs[i + 2] === worktree)).toBe(-1);
    expect(roArgs.findIndex((a, i) => a === "--bind" && roArgs[i + 1] === tempDir && roArgs[i + 2] === tempDir)).toBeGreaterThan(-1);
  });

  it("wires platform sandbox plans to sandbox-exec or bwrap", () => {
    const darwin = buildShellSandboxPlan(cfg(), "echo hi", { kind: "darwin-sandbox-exec", bin: "/usr/bin/sandbox-exec" });
    expect(darwin.bin).toBe("/usr/bin/sandbox-exec");
    expect(darwin.kind).toBe("darwin-sandbox-exec");
    expect(darwin.args[0]).toBe("-p");
    expect(darwin.args.slice(-3)).toEqual(["/bin/sh", "-c", "echo hi"]);
    expect(darwin.args[1]).toContain("(deny default)");
    const linux = buildShellSandboxPlan(cfg(), "echo hi", { kind: "linux-bwrap", bin: "/usr/bin/bwrap" });
    expect(linux.kind).toBe("linux-bwrap");
    expect(linux.bin).toBe("/usr/bin/bwrap");
    expect(linux.args).toEqual(buildLinuxBwrapArgs(cfg(), "echo hi"));
  });

  it("detects platform sandbox tooling and fails closed with a reason when absent", () => {
    const detected = detectShellSandbox();
    if (process.platform === "darwin") {
      if (detected) expect(detected.kind).toBe("darwin-sandbox-exec");
    } else if (process.platform === "linux") {
      if (detected) expect(detected.kind).toBe("linux-bwrap");
    } else {
      expect(detected).toBeUndefined();
    }
    const vetting = vetShellSandbox(cfg());
    expect(typeof vetting.available).toBe("boolean");
    if (!vetting.available) {
      expect((vetting as { reason: string }).reason.length).toBeGreaterThan(0);
      const tools = createWorkspaceTools(cfg());
      expect(tools.bashAvailable).toBe(false);
      expect(tools.toolNames).not.toContain("bash");
    }
  });

  it("canonicalizes the self-test probe directory when TMPDIR is a noncanonical alias", () => {
    const previousTmpdir = process.env.TMPDIR;
    const alias = join(base, "tmp-alias");
    symlinkSync(tempDir, alias);
    // Cold probe lives under tempDir via a noncanonical alias, so only canonicalization detects overlap.
    process.env.TMPDIR = alias;
    try {
      const vetting = vetShellSandbox(cfg());
      if (HAS_NATIVE_SANDBOX) {
        expect(vetting).toMatchObject({ available: true });
      } else if (!vetting.available) {
        expect((vetting as { reason: string }).reason).not.toContain("did not deny reads/writes outside the workspace");
        expect((vetting as { reason: string }).reason).not.toContain("could not create an isolated probe directory");
      }
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
    }
  });
});

describe("shell environment and command policy", () => {
  it("passes only explicit safe environment variables with private HOME/TMPDIR", () => {
    const env = buildShellEnv(cfg(), {
      PATH: "/usr/bin:/bin",
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
      HOME: "/home/real-user",
      OPENCODE_API_KEY: "secret-1",
      ANTHROPIC_API_KEY: "secret-2",
      AWS_SECRET_ACCESS_KEY: "secret-3",
      GH_TOKEN: "secret-4",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      TMPDIR: "/tmp/real",
    });
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.LANG).toBe("en_US.UTF-8");
    expect(env.TERM).toBe("xterm-256color");
    expect(env.HOME).toBe(join(tempDir, "home"));
    expect(env.TMPDIR).toBe(tempDir);
    expect(env.TMP).toBe(tempDir);
    expect(env.TEMP).toBe(tempDir);
    expect(env.XDG_CONFIG_HOME?.startsWith(tempDir)).toBe(true);
    expect(env.GIT_OPTIONAL_LOCKS).toBe("0");
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    for (const key of [
      "OPENCODE_API_KEY",
      "ANTHROPIC_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
      "GH_TOKEN",
      "SSH_AUTH_SOCK",
    ]) {
      expect(env[key]).toBeUndefined();
    }
    expect(Object.keys(env)).not.toContain("OPENCODE_API_KEY");
  });

  it("rejects unsafe process introspection, credential reads and environment dumps", () => {
    const bad = [
      "ps aux",
      "echo hi; ps aux",
      "/bin/ps -ef",
      "pgrep node",
      "pkill sleep",
      "lsof -i",
      "top -l 1",
      "sysctl kern.proc",
      "launchctl list",
      "osascript -e 'return 1'",
      "security find-generic-password -s x",
      "dtruss -f ls",
      "cat /proc/self/environ",
      "cat /proc/$$/cmdline",
      "ls /sys/kernel",
      "cat ~/.ssh/id_rsa",
      "cat $HOME/.aws/credentials",
      "cat ${HOME}/.netrc",
      "cat /Users/someone/.ssh/id_ed25519",
      "cat /home/user/.npmrc",
      "cat /root/.git-credentials",
      "cat .ssh/id_rsa",
      "cat /etc/shadow",
      "cat /etc/sudoers",
      "printenv",
      "env",
      "echo hi && printenv",
      "export -p",
      "xargs ps",
      "setsid sleep 30",
      "/usr/bin/setsid true",
      "echo hi && setsid sleep 30",
      "exec setsid sleep 30",
      "sh -c 'setsid sleep 30'",
      "daemon sleep 30",
      "start-stop-daemon --start -- sleep 30",
      "disown %1",
      "set -m; sleep 30 & wait",
      "set -o monitor; sleep 30 &",
    ];
    for (const command of bad) {
      for (const readOnly of [false, true]) {
        const violation = checkShellCommand(command, { readOnly });
        expect(violation, `expected rejection: ${command}`).not.toBeNull();
        expect(violation!.code).toBe("UNSAFE_COMMAND");
      }
    }
    for (const command of [
      "ls -la",
      "grep -rn needle src",
      "node --check script.js",
      "git status",
      "git diff --stat",
      "git log --oneline -5",
      "echo 'ps aux' > notes.txt",
      "env FOO=1 node --version",
      "printf '%s' \"$HOME\"",
      "set -e; echo ok",
    ]) {
      expect(checkShellCommand(command, { readOnly: false }), `expected allow: ${command}`).toBeNull();
    }
    expect(checkShellCommand("", { readOnly: false })).not.toBeNull();
    expect(checkShellCommand("echo hi", { readOnly: false })?.code).toBeUndefined();
  });

  it("makes read-only shell policy reject Git mutations but allow read-only Git", () => {
    const allowed = [
      "git status",
      "git diff",
      "git diff --stat",
      "git log --oneline -5",
      "git show HEAD",
      "git rev-parse HEAD",
      "git ls-files",
      "git grep needle",
      "git branch",
      "git branch -a",
      "git branch --show-current",
      "git branch --list feature*",
      "git tag",
      "git tag -l",
      "git config user.name",
      "git config --get user.name",
      "git config --list",
      "git remote -v",
      "git remote",
      "git stash list",
      "git worktree list",
      "git symbolic-ref HEAD",
      "git reflog show",
      "git -C sub status",
      "echo hi | git log --oneline",
    ];
    for (const command of allowed) {
      expect(checkShellCommand(command, { readOnly: true }), `expected allow: ${command}`).toBeNull();
    }
    const rejected = [
      "git commit -m x",
      "git add .",
      "git add -A",
      "git reset --hard",
      "git checkout -b feature",
      "git switch main",
      "git merge other",
      "git rebase main",
      "git push",
      "git fetch",
      "git pull",
      "git clean -fd",
      "git rm file",
      "git mv a b",
      "git restore file",
      "git stash",
      "git stash drop",
      "git branch new-branch",
      "git branch -d old",
      "git tag v1",
      "git tag -d v1",
      "git config user.name Test",
      "git config --add user.name Test",
      "git config --unset user.name",
      "git remote add origin url",
      "git remote set-url origin url",
      "git worktree add ../x",
      "git worktree remove ../x",
      "git symbolic-ref HEAD refs/heads/x",
      "git submodule update --init",
      "git init",
      "git -C . commit -m x",
      "echo hi && git commit -m x",
      "env FOO=1 git commit -m x",
      "git -c user.name=x commit -m x",
    ];
    for (const command of rejected) {
      const violation = checkShellCommand(command, { readOnly: true });
      expect(violation, `expected rejection: ${command}`).not.toBeNull();
      expect(violation!.code).toBe("READ_ONLY_GIT");
    }
    // A writable helper may call mutating git commands from the policy layer; the OS sandbox
    // still mounts the shared git admin read-only.
    expect(checkShellCommand("git commit -m x", { readOnly: false })).toBeNull();
  });
});

describe("runShellProcess", () => {
  const shellEnv = () => ({ PATH: process.env.PATH || "/usr/bin:/bin", HOME: base, TMPDIR: base });

  it("captures combined output and exit status", async () => {
    const result = await runShellProcess("/bin/sh", ["-c", "echo out; echo err >&2; exit 3"], {
      cwd: base,
      env: shellEnv(),
      timeoutMs: 5000,
    });
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(3);
    expect(result.timedOut).toBe(false);
    expect(result.aborted).toBe(false);
    expect(result.output).toContain("out");
    expect(result.output).toContain("err");
  });

  it("timeout kills the process group and its descendants", async () => {
    const pidFile = join(base, "timeout-child.pid");
    const result = await runShellProcess(
      "/bin/sh",
      ["-c", `sleep 30 & echo $! > ${shq(pidFile)}; wait`],
      { cwd: base, env: shellEnv(), timeoutMs: 300 },
    );
    expect(result.timedOut).toBe(true);
    expect(result.ok).toBe(false);
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    await waitDead(pid);
  });

  it("cancellation kills the process group and resolves promptly", async () => {
    const pidFile = join(base, "abort-child.pid");
    const controller = new AbortController();
    const pending = runShellProcess(
      "/bin/sh",
      ["-c", `sleep 30 & echo $! > ${shq(pidFile)}; wait`],
      { cwd: base, env: shellEnv(), timeoutMs: 10_000, signal: controller.signal },
    );
    expect(await waitFor(() => existsSync(pidFile), 2000)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    const started = Date.now();
    controller.abort();
    const result = await pending;
    expect(result.aborted).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
    await waitDead(pid);
  });

  it("returns immediately when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runShellProcess("/bin/sh", ["-c", "echo should-not-run"], {
      cwd: base,
      env: shellEnv(),
      timeoutMs: 5000,
      signal: controller.signal,
    });
    expect(result.aborted).toBe(true);
    expect(result.output).toBe("");
  });

  it("bounds settlement when a session-detached descendant holds the pipes open", async () => {
    const pidFile = join(base, "detached.pid");
    const script =
      "const {spawn}=require('node:child_process');" +
      "const fs=require('node:fs');" +
      "const c=spawn('/bin/sleep',['30'],{detached:true,stdio:'inherit'});" +
      `fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid));` +
      "c.unref();";
    const started = Date.now();
    const result = await runShellProcess(
      "/bin/sh",
      ["-c", `${shq(process.execPath)} -e ${shq(script)}`],
      { cwd: base, env: shellEnv(), timeoutMs: 10_000 },
    );
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(existsSync(pidFile)).toBe(true);
    const detachedPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(detachedPid) && detachedPid > 0).toBe(true);
    try {
      expect(isAlive(detachedPid)).toBe(true);
    } finally {
      try { process.kill(detachedPid, "SIGKILL"); } catch { /* already gone */ }
    }
    await waitDead(detachedPid);
  });
});

describe("MCP workspace tool server", () => {
  it("registers only the allowed tool schemas and no root arguments", async () => {
    writeFileSync(join(worktree, "hello.txt"), "hello from mcp");
    const server = createWorkspaceToolServer(cfg({ readOnly: true }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "native-tools-test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toContain("read_file");
      expect(names).toContain("glob");
      expect(names).toContain("grep");
      expect(names).not.toContain("write_file");
      expect(names).not.toContain("edit_file");
      expect(names.includes("bash")).toBe(HAS_NATIVE_SANDBOX);
      const props = (name: string): string[] => {
        const schema = tools.find((t) => t.name === name)?.inputSchema as
          | { properties?: Record<string, unknown> }
          | undefined;
        return Object.keys(schema?.properties ?? {}).sort();
      };
      expect(props("read_file")).toEqual(["file_path", "limit", "offset"]);
      expect(props("glob")).toEqual(["pattern"]);
      expect(props("grep")).toEqual(["path", "pattern"]);
      for (const t of tools) {
        const schema = t.inputSchema as { properties?: Record<string, unknown> };
        for (const forbidden of ["root", "worktree", "cwd", "workspace", "config"]) {
          expect(Object.keys(schema.properties ?? {})).not.toContain(forbidden);
        }
      }
      const res = (await client.callTool({ name: "read_file", arguments: { file_path: "hello.txt" } })) as {
        isError?: boolean;
        content: { type: string; text: string }[];
      };
      expect(res.isError).not.toBe(true);
      expect(JSON.parse(res.content[0]!.text).content).toBe("hello from mcp");
      const bad = (await client.callTool({ name: "read_file", arguments: { file_path: "../outside" } })) as {
        isError?: boolean;
        content: { type: string; text: string }[];
      };
      expect(bad.isError).toBe(true);
      expect(JSON.parse(bad.content[0]!.text).code).toBe("FORBIDDEN_PATH");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("registers write/edit with exact schemas for writable roles and calls them over MCP", async () => {
    const server = createWorkspaceToolServer(cfg());
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "native-tools-test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toContain("write_file");
      expect(names).toContain("edit_file");
      const props = (name: string): string[] => {
        const schema = tools.find((t) => t.name === name)?.inputSchema as
          | { properties?: Record<string, unknown> }
          | undefined;
        return Object.keys(schema?.properties ?? {}).sort();
      };
      expect(props("write_file")).toEqual(["file_path", "text"]);
      expect(props("edit_file")).toEqual(["file_path", "new_string", "old_string"]);
      if (names.includes("bash")) {
        expect(props("bash")).toEqual(["command", "timeoutMs"]);
      }
      const writeRes = (await client.callTool({
        name: "write_file",
        arguments: { file_path: "nested/from-mcp.txt", text: "first\n" },
      })) as { isError?: boolean; content: { text: string }[] };
      expect(writeRes.isError).not.toBe(true);
      const editRes = (await client.callTool({
        name: "edit_file",
        arguments: { file_path: "nested/from-mcp.txt", old_string: "first", new_string: "second" },
      })) as { isError?: boolean; content: { text: string }[] };
      expect(editRes.isError).not.toBe(true);
      expect(readFileSync(join(worktree, "nested/from-mcp.txt"), "utf8")).toBe("second\n");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("CLI serves tuned_workspace over stdio from a private config file and rejects bad usage", async () => {
    const distServer = resolve(import.meta.dirname, "..", "dist", "runtime", "native-tool-server.js");
    expect(existsSync(distServer)).toBe(true);
    const usage = spawnSync(process.execPath, [distServer], { encoding: "utf8", timeout: 10_000 });
    expect(usage.status).toBe(1);
    expect(usage.stderr).toContain("usage");

    const badConfig = join(base, "bad-config.json");
    writeFileSync(badConfig, JSON.stringify({ ...cfg(), allowedDomains: ["example.com"] }), { mode: 0o600 });
    const rejected = spawnSync(process.execPath, [distServer, badConfig], { encoding: "utf8", timeout: 10_000 });
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toMatch(/not supported|unavailable/i);

    writeFileSync(join(worktree, "cli.txt"), "from-cli\n");
    const configFile = join(base, "config.json");
    writeFileSync(configFile, JSON.stringify(cfg()), { mode: 0o600 });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [distServer, configFile],
      cwd: base,
      env,
    });
    const client = new Client({ name: "native-tools-cli-test", version: "0" });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain("read_file");
      const res = (await client.callTool({ name: "read_file", arguments: { file_path: "cli.txt" } })) as {
        isError?: boolean;
        content: { text: string }[];
      };
      expect(res.isError).not.toBe(true);
      expect(JSON.parse(res.content[0]!.text).content).toBe("from-cli");
    } finally {
      await client.close();
    }
  });
});

describe("native OS sandbox bash tool", () => {
  it.runIf(HAS_NATIVE_SANDBOX)(
    "runs commands with sanitized env and blocks reads/writes outside workspace and temp",
    async () => {
      const outside = join(base, "outside-secret.txt");
      const outsideWrite = join(base, "outside-write.txt");
      writeFileSync(outside, "NATIVE-OUTSIDE-SECRET");
      const previous = process.env.TUNED_NATIVE_SECRET;
      process.env.TUNED_NATIVE_SECRET = "LEAK-ME";
      try {
        const tools = createWorkspaceTools(cfg());
        expect(tools.bashAvailable).toBe(true);
        expect(tools.toolNames).toContain("bash");
        const envResult = await ok(tools, "bash", {
          command: "printf '%s|%s|%s' \"$TUNED_NATIVE_SECRET\" \"$HOME\" \"$TMPDIR\"",
        });
        expect(envResult.exitCode).toBe(0);
        expect(envResult.output).toBe(`|${join(tempDir, "home")}|${tempDir}`);
        expect(envResult.output).not.toContain("LEAK-ME");

        const inside = await ok(tools, "bash", {
          command: `printf data > ${shq(join(worktree, "inside.txt"))}`,
        });
        expect(inside.exitCode).toBe(0);
        expect(readFileSync(join(worktree, "inside.txt"), "utf8")).toBe("data");

        const scratch = await ok(tools, "bash", {
          command: `printf scratch > ${shq(join(tempDir, "scratch.txt"))}`,
        });
        expect(scratch.exitCode).toBe(0);
        expect(readFileSync(join(tempDir, "scratch.txt"), "utf8")).toBe("scratch");

        const escapedWrite = await ok(tools, "bash", {
          command: `printf escaped > ${shq(outsideWrite)}`,
        });
        expect(escapedWrite.ok).toBe(false);
        expect(existsSync(outsideWrite)).toBe(false);

        const escapedRead = await ok(tools, "bash", { command: `/bin/cat ${shq(outside)}` });
        expect(escapedRead.output).not.toContain("NATIVE-OUTSIDE-SECRET");
        expect(escapedRead.exitCode).not.toBe(0);
      } finally {
        if (previous === undefined) delete process.env.TUNED_NATIVE_SECRET;
        else process.env.TUNED_NATIVE_SECRET = previous;
      }
    },
  );

  it.runIf(HAS_NATIVE_SANDBOX)("read-only bash cannot mutate workspace files or Git", async () => {
    writeFileSync(join(worktree, "tracked.txt"), "original\n");
    const tools = createWorkspaceTools(cfg({ readOnly: true }));
    expect(tools.bashAvailable).toBe(true);
    const read = await ok(tools, "bash", { command: `/bin/cat ${shq(join(worktree, "tracked.txt"))}` });
    expect(read.exitCode).toBe(0);
    expect(read.output).toBe("original");
    const overwrite = await ok(tools, "bash", {
      command: `printf changed > ${shq(join(worktree, "tracked.txt"))}`,
    });
    expect(overwrite.ok).toBe(false);
    expect(readFileSync(join(worktree, "tracked.txt"), "utf8")).toBe("original\n");
    const create = await ok(tools, "bash", {
      command: `printf x > ${shq(join(worktree, "new.txt"))}`,
    });
    expect(create.ok).toBe(false);
    expect(existsSync(join(worktree, "new.txt"))).toBe(false);
    const scratch = await ok(tools, "bash", {
      command: `printf ok > ${shq(join(tempDir, "ro-scratch.txt"))}`,
    });
    expect(scratch.exitCode).toBe(0);
    expect(readFileSync(join(tempDir, "ro-scratch.txt"), "utf8")).toBe("ok");
    const gitMutation = await tools.invoke("bash", { command: "git commit -m nope" });
    expect(gitMutation.ok).toBe(false);
    if (!gitMutation.ok) expect(gitMutation.code).toBe("READ_ONLY_GIT");
  });

  it.runIf(HAS_NATIVE_SANDBOX)("bash cannot create hard links to Git metadata or outside files", async () => {
    mkdirSync(join(worktree, ".git"), { recursive: true });
    writeFileSync(join(worktree, ".git", "HEAD"), "ref: refs/heads/main\n");
    const outside = join(base, "outside-link-target.txt");
    writeFileSync(outside, "outside\n");
    const tools = createWorkspaceTools(cfg());
    const gitAlias = join(worktree, "git-head-alias");
    const linkGit = await ok(tools, "bash", {
      command: `ln ${shq(join(worktree, ".git", "HEAD"))} ${shq(gitAlias)}`,
    });
    expect(linkGit.ok).toBe(false);
    expect(existsSync(gitAlias)).toBe(false);
    expect(readFileSync(join(worktree, ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    const outsideAlias = join(worktree, "outside-alias");
    const linkOutside = await ok(tools, "bash", {
      command: `ln ${shq(outside)} ${shq(outsideAlias)}`,
    });
    expect(linkOutside.ok).toBe(false);
    expect(existsSync(outsideAlias)).toBe(false);
  });

  it.runIf(HAS_NATIVE_SANDBOX)("bash timeout kills the sandboxed process and its descendants", async () => {
    const tools = createWorkspaceTools(cfg());
    // Use a heartbeat file rather than a PID: bwrap's PID namespace makes `$!` local to the sandbox.
    const tickFile = join(tempDir, "ticks.txt");
    const result = await ok(tools, "bash", {
      command:
        `(for i in 1 2 3 4 5 6 7 8 9 10; do /bin/sleep 0.2; echo tick >> ${shq(tickFile)}; done) & wait`,
      timeoutMs: 250,
    });
    expect(result.timedOut).toBe(true);
    expect(result.ok).toBe(false);
    await new Promise((resolveWait) => setTimeout(resolveWait, 900));
    const ticks = existsSync(tickFile)
      ? readFileSync(tickFile, "utf8").split("\n").filter((line) => line.length > 0).length
      : 0;
    expect(ticks).toBeLessThanOrEqual(2);
  });

  it.runIf(HAS_NATIVE_SANDBOX && existsSync("/usr/bin/curl"))(
    "bash blocks outbound network and localhost connections",
    async () => {
      let hits = 0;
      const server = createHttpServer((_req, res) => {
        hits++;
        res.end("NATIVE-NETWORK-LEAK");
      });
      await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
      try {
        const addr = server.address();
        const port = addr && typeof addr === "object" ? addr.port : 0;
        const tools = createWorkspaceTools(cfg());
        const result = await ok(tools, "bash", {
          command: `/usr/bin/curl -sS --max-time 2 http://127.0.0.1:${port}/`,
          timeoutMs: 5000,
        });
        expect(result.output).not.toContain("NATIVE-NETWORK-LEAK");
        expect(result.ok).toBe(false);
        expect(hits).toBe(0);
      } finally {
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      }
    },
  );
});

describe("native tool server lifecycle", () => {
  const tickCount = (file: string): number =>
    existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0).length : 0;

  async function startTickingBash(srv: RawToolServer, tickFile: string): Promise<{ pending: Promise<unknown> }> {
    const pending = srv
      .request("tools/call", {
        name: "bash",
        arguments: {
          command: `(while true; do /bin/sleep 0.05; echo tick >> ${shq(tickFile)}; done) & wait`,
          timeoutMs: 120_000,
        },
      })
      .catch((e) => e);
    expect(await waitFor(() => existsSync(tickFile), 3000)).toBe(true);
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    return { pending };
  }

  async function expectTicksStop(tickFile: string): Promise<void> {
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    const settled = tickCount(tickFile);
    await new Promise((resolveWait) => setTimeout(resolveWait, 400));
    expect(tickCount(tickFile)).toBe(settled);
  }

  function writeServerConfig(): string {
    const configFile = join(base, "server-config.json");
    writeFileSync(configFile, JSON.stringify(cfg()), { mode: 0o600 });
    return configFile;
  }

  it.runIf(HAS_NATIVE_SANDBOX)("kills active detached bash groups on SIGTERM", async () => {
    expect(existsSync(resolve(import.meta.dirname, "..", "dist", "runtime", "native-tool-server.js"))).toBe(true);
    const configFile = writeServerConfig();
    const tickFile = join(tempDir, "signal-ticks.txt");
    const srv = await connectRawToolServer(configFile, base);
    try {
      const { pending } = await startTickingBash(srv, tickFile);
      expect(typeof srv.child.pid).toBe("number");
      srv.child.kill("SIGTERM");
      const exit = await waitServerExit(srv);
      expect(exit.signal ?? exit.code).not.toBeNull();
      await pending;
      await expectTicksStop(tickFile);
    } finally {
      if (srv.child.exitCode === null && srv.child.signalCode === null) srv.child.kill("SIGKILL");
    }
  });

  it.runIf(HAS_NATIVE_SANDBOX)("kills active detached bash groups on stdio EOF", async () => {
    const configFile = writeServerConfig();
    const tickFile = join(tempDir, "eof-ticks.txt");
    const srv = await connectRawToolServer(configFile, base);
    try {
      const { pending } = await startTickingBash(srv, tickFile);
      srv.child.stdin?.end();
      const exit = await waitServerExit(srv);
      expect(exit.signal ?? exit.code).not.toBeNull();
      await pending;
      await expectTicksStop(tickFile);
    } finally {
      if (srv.child.exitCode === null && srv.child.signalCode === null) srv.child.kill("SIGKILL");
    }
  });
});
