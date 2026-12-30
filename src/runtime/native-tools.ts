import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  ftruncateSync,
  openSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from "node:path";
import { createContext, Script } from "node:vm";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { HarnessError } from "../errors.js";
import { VERSION } from "../version.js";

/** Trusted per-run configuration; the server never takes a workspace/root path from tool calls. */
export interface NativeToolsConfig {
  /** Worktree/workspace root (canonicalized with realpath on load). */
  worktree: string;
  /** Read-only roles get no write/edit tools and a read-only shell sandbox. */
  readOnly: boolean;
  /** Private scratch directory; the only location outside the worktree the shell may write. */
  tempDir: string;
  /** Shared git directory, made read-only in the shell sandbox when provided. */
  gitCommonDir?: string;
}

const CONFIG_KEYS = new Set(["worktree", "readOnly", "tempDir", "gitCommonDir"]);
const ALLOWLIST_KEY_RE = /(allow|domain|host|network|egress|firewall|proxy|internet)/i;
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_READ_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_READ_LIMIT = 2000;
const MAX_READ_LIMIT = 10_000;
const MAX_GLOB_RESULTS = 1000;
const MAX_WALK_ENTRIES = 20_000;
const MAX_WALK_DEPTH = 32;
const MAX_GREP_MATCHES = 200;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_GREP_LINE_CHARS = 500;
/** Only this much of each line is matched, and regex execution per call has this total budget. */
const MAX_GREP_MATCH_CHARS = 10_000;
const GREP_REGEX_BUDGET_MS = 5000;
const MAX_BASH_COMMAND_CHARS = 100_000;
const DEFAULT_BASH_TIMEOUT_MS = 120_000;
const MAX_BASH_TIMEOUT_MS = 600_000;
const MAX_SHELL_OUTPUT_CHARS = 100_000;
const KILL_GRACE_MS = 1000;
const FORCE_SETTLE_MS = 250;
const SANDBOX_PROBE_TIMEOUT_MS = 5000;
const MAX_SYMLINK_HOPS = 40;
const PIPE_SETTLE_MS = 500;

/** Process groups of in-flight shell commands, so the server can kill them on signal/EOF. */
const activeShellProcessGroups = new Map<number, (signal: NodeJS.Signals) => void>();

/** Kill every in-flight detached shell process group. Returns how many groups were signalled. */
export function killActiveShellProcesses(signal: NodeJS.Signals = "SIGKILL"): number {
  let count = 0;
  for (const killGroup of [...activeShellProcessGroups.values()]) {
    try {
      killGroup(signal);
      count++;
    } catch {
      // group already gone
    }
  }
  return count;
}

export const TOOL_NAMES = ["read_file", "glob", "grep", "write_file", "edit_file"] as const;
export const ALL_TOOL_NAMES = [...TOOL_NAMES, "bash"] as const;

function pathHasControlChars(p: string): boolean {
  return /[\u0000-\u001f]/.test(p);
}

function configString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new HarnessError("BAD_CONFIG", `${field} must be a non-empty string`);
  }
  if (pathHasControlChars(value)) {
    throw new HarnessError("BAD_CONFIG", `${field} must not contain control characters`);
  }
  return value;
}

function canonicalDir(raw: string, field: string): string {
  const real = resolvePathStrict(resolve(raw));
  if (real === null) {
    throw new HarnessError("BAD_CONFIG", `${field} is not an accessible path: ${raw}`);
  }
  let st;
  try {
    st = statSync(real);
  } catch {
    throw new HarnessError("BAD_CONFIG", `${field} is not accessible: ${raw}`);
  }
  if (!st.isDirectory()) {
    throw new HarnessError("BAD_CONFIG", `${field} must be a directory: ${raw}`);
  }
  return real;
}

/** True if target is root itself or lies beneath root (canonical paths). */
function isInsideOrEqual(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

function pathsOverlap(a: string, b: string): boolean {
  return isInsideOrEqual(a, b) || isInsideOrEqual(b, a);
}

/** Validate and canonicalize a native workspace tool config object. */
export function validateNativeToolsConfig(input: unknown): NativeToolsConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HarnessError("BAD_CONFIG", "Native tool config must be a JSON object");
  }
  const obj = input as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (CONFIG_KEYS.has(key)) continue;
    if (ALLOWLIST_KEY_RE.test(key)) {
      throw new HarnessError(
        "UNSUPPORTED_ALLOWLIST",
        `Config field '${key}' is not supported: network allowlists/egress rules are unavailable; the shell sandbox always blocks network access.`,
      );
    }
    throw new HarnessError("BAD_CONFIG", `Unknown native tool config field: ${key}`);
  }
  const worktreeRaw = configString(obj.worktree, "worktree");
  const tempRaw = configString(obj.tempDir, "tempDir");
  if (typeof obj.readOnly !== "boolean") {
    throw new HarnessError("BAD_CONFIG", "readOnly must be a boolean");
  }
  const readOnly = obj.readOnly as boolean;
  let gitRaw: string | undefined;
  if (obj.gitCommonDir !== undefined) gitRaw = configString(obj.gitCommonDir, "gitCommonDir");

  const worktree = canonicalDir(worktreeRaw, "worktree");
  const tempDir = canonicalDir(tempRaw, "tempDir");
  const gitCommonDir = gitRaw === undefined ? undefined : canonicalDir(gitRaw, "gitCommonDir");

  if (worktree === parsePath(worktree).root) {
    throw new HarnessError("BAD_CONFIG", "worktree must not be the filesystem root");
  }
  if (tempDir === parsePath(tempDir).root) {
    throw new HarnessError("BAD_CONFIG", "tempDir must not be the filesystem root");
  }
  if (pathsOverlap(worktree, tempDir)) {
    throw new HarnessError("BAD_CONFIG", "tempDir must be separate from worktree");
  }
  if (gitCommonDir !== undefined) {
    if (gitCommonDir === parsePath(gitCommonDir).root) {
      throw new HarnessError("BAD_CONFIG", "gitCommonDir must not be the filesystem root");
    }
    if (isInsideOrEqual(gitCommonDir, worktree)) {
      throw new HarnessError("BAD_CONFIG", "worktree must not be inside gitCommonDir");
    }
    if (pathsOverlap(tempDir, gitCommonDir)) {
      throw new HarnessError("BAD_CONFIG", "tempDir must be separate from gitCommonDir");
    }
  }
  return {
    worktree,
    readOnly,
    tempDir,
    ...(gitCommonDir !== undefined ? { gitCommonDir } : {}),
  };
}

/** Read and validate the private JSON config file passed to the CLI. */
export function loadNativeToolsConfig(configPath: string): NativeToolsConfig {
  if (typeof configPath !== "string" || configPath.length === 0 || configPath.includes("\0")) {
    throw new HarnessError("BAD_CONFIG", "config path must be a non-empty path");
  }
  let text: string;
  try {
    const st = statSync(configPath);
    if (!st.isFile()) throw new HarnessError("BAD_CONFIG", "config must be a regular file");
    if (st.size > MAX_CONFIG_BYTES) throw new HarnessError("BAD_CONFIG", "config file is too large");
    text = readFileSync(configPath, "utf8");
  } catch (e) {
    if (e instanceof HarnessError) throw e;
    throw new HarnessError("CONFIG_UNREADABLE", `Cannot read native tool config: ${e instanceof Error ? e.message : String(e)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HarnessError("BAD_CONFIG", "Native tool config is not valid JSON");
  }
  return validateNativeToolsConfig(parsed);
}

/**
 * Resolve a path component by component, following symlinks and applying ".." after symlink
 * resolution. Returns null on a symlink loop, hop overflow, or any non-ENOENT error.
 */
function resolvePathStrict(p: string): string | null {
  const stack = (isAbsolute(p) ? p : resolve(p)).split(sep).reverse();
  let cur: string = sep;
  let hops = 0;
  while (stack.length) {
    const c = stack.pop()!;
    if (c === "" || c === ".") continue;
    if (c === "..") {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, c);
    try {
      const lst = lstatSync(next);
      if (lst.isSymbolicLink()) {
        if (++hops > MAX_SYMLINK_HOPS) return null;
        const target = readlinkSync(next);
        if (isAbsolute(target)) cur = sep;
        stack.push(...target.split(sep).reverse());
        continue;
      }
      // Existing non-symlink component: canonicalize its on-disk spelling so case-insensitive
      // filesystem aliases (for example `.GIT` vs `.git`) resolve to the real path. POSIX
      // realpath() preserves the caller's casing on macOS, so match against directory entries.
      let canonical = next;
      try {
        const entries = readdirSync(cur);
        if (!entries.includes(c)) {
          const lower = c.toLowerCase();
          const actual = entries.find((name) => name.toLowerCase() === lower);
          if (actual !== undefined) canonical = join(cur, actual);
        }
      } catch {
        // Unreadable parent: keep the resolved spelling; callers still apply case-folded checks.
      }
      cur = canonical;
      continue;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
    }
    cur = next;
  }
  return cur;
}

interface ConfinedPath {
  absolute: string;
  /** Workspace-relative POSIX path; "" for the workspace root itself. */
  relative: string;
}

function displayPath(rel: string): string {
  return rel === "" ? "." : rel.split(sep).join("/");
}

function resolveConfined(config: NativeToolsConfig, rawPath: unknown, field: string): ConfinedPath {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new HarnessError("BAD_ARGUMENT", `${field} must be a non-empty string`);
  }
  if (rawPath.includes("\0")) {
    throw new HarnessError("BAD_ARGUMENT", `${field} must not contain NUL bytes`);
  }
  if (rawPath.startsWith("~")) {
    throw new HarnessError("FORBIDDEN_PATH", `Paths starting with ~ are not allowed: ${rawPath}`);
  }
  const root = config.worktree;
  const candidate = isAbsolute(rawPath) ? rawPath : root + sep + rawPath;
  const target = resolvePathStrict(candidate);
  if (target === null) {
    throw new HarnessError("FORBIDDEN_PATH", `Cannot resolve path safely: ${rawPath}`);
  }
  if (!isInsideOrEqual(root, target)) {
    throw new HarnessError("FORBIDDEN_PATH", `Path is outside the workspace: ${rawPath}`);
  }
  const rel = relative(root, target);
  return { absolute: target, relative: rel === "" ? "" : rel };
}

function assertNotGitMetadata(config: NativeToolsConfig, resolved: ConfinedPath, rawPath: string): void {
  if (config.gitCommonDir && isInsideOrEqual(config.gitCommonDir, resolved.absolute)) {
    throw new HarnessError("FORBIDDEN_PATH", `Refusing to modify Git metadata: ${rawPath}`);
  }
  // Check the requested spelling too: a `.git` symlink resolves to a path without that segment.
  const segments = [...rawPath.split(/[\\/]/), ...resolved.relative.split(sep)];
  if (segments.some((segment) => segment.toLowerCase() === ".git")) {
    throw new HarnessError("FORBIDDEN_PATH", `Refusing to modify Git metadata: ${rawPath}`);
  }
}

function assertNotHardLinked(st: { nlink: number }, rawPath: string): void {
  if (st.nlink > 1) {
    throw new HarnessError("FORBIDDEN_PATH", `Refusing to write hard-linked file: ${rawPath}`);
  }
}

/**
 * Open a confined file and check, before any content is read or written, that the descriptor is the
 * file found inside the workspace. A parent swapped for a symlink after the first check opens some
 * other inode. Node has no openat, so this narrows the race without closing it.
 */
function openConfined(config: NativeToolsConfig, path: string, flags: number, rawPath: string): number {
  const fd = openSync(path, flags | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK, 0o666);
  try {
    const opened = fstatSync(fd);
    assertNotHardLinked(opened, rawPath);
    const real = resolvePathStrict(path);
    const found = real !== null && isInsideOrEqual(config.worktree, real) ? lstatSync(real) : undefined;
    if (!opened.isFile() || found?.dev !== opened.dev || found.ino !== opened.ino) {
      throw new HarnessError("FORBIDDEN_PATH", `Path changed while opening: ${rawPath}`);
    }
    return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

function replaceContent(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  ftruncateSync(fd, 0);
  for (let done = 0; done < bytes.length; ) done += writeSync(fd, bytes, done, bytes.length - done, done);
}

function asArgsObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HarnessError("BAD_ARGUMENT", "Tool arguments must be an object");
  }
  return value as Record<string, unknown>;
}

function expectOnlyKeys(args: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new HarnessError("BAD_ARGUMENT", `Unknown argument: ${key}`);
  }
}

function requireStringArg(args: Record<string, unknown>, key: string, allowEmpty = false): string {
  const value = args[key];
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
    throw new HarnessError("BAD_ARGUMENT", `${key} must be a ${allowEmpty ? "" : "non-empty "}string`);
  }
  return value;
}

function optionalIntegerArg(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HarnessError("BAD_ARGUMENT", `${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function splitTextLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function readFileTool(config: NativeToolsConfig, args: Record<string, unknown>): unknown {
  expectOnlyKeys(args, ["file_path", "offset", "limit"]);
  const filePath = requireStringArg(args, "file_path");
  const offset = optionalIntegerArg(args, "offset", 0, Number.MAX_SAFE_INTEGER) ?? 0;
  const limit = optionalIntegerArg(args, "limit", 1, MAX_READ_LIMIT) ?? DEFAULT_READ_LIMIT;
  const resolved = resolveConfined(config, filePath, "file_path");
  if (resolved.relative === "") {
    throw new HarnessError("BAD_ARGUMENT", `Path is the workspace directory: ${filePath}`);
  }
  let st;
  try {
    st = statSync(resolved.absolute);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new HarnessError("NOT_FOUND", `File not found: ${filePath}`);
    throw new HarnessError("IO_ERROR", `Cannot access ${filePath}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (st.isDirectory()) throw new HarnessError("BAD_ARGUMENT", `Path is a directory: ${filePath}`);
  if (!st.isFile()) throw new HarnessError("BAD_ARGUMENT", `Path is not a regular file: ${filePath}`);
  if (st.size > MAX_READ_FILE_BYTES) {
    throw new HarnessError("TOO_LARGE", `File is too large to read (${st.size} bytes): ${filePath}`);
  }
  const text = readFileSync(resolved.absolute, "utf8");
  const lines = splitTextLines(text);
  const selected = lines.slice(offset, offset + limit);
  const truncated = offset + selected.length < lines.length;
  return {
    path: displayPath(resolved.relative),
    content: selected.join("\n"),
    offset,
    limit,
    returnedLines: selected.length,
    totalLines: lines.length,
    truncated,
  };
}

const MAX_WRITE_BYTES = 50 * 1024 * 1024;

function writeFileTool(config: NativeToolsConfig, args: Record<string, unknown>): unknown {
  expectOnlyKeys(args, ["file_path", "text"]);
  const filePath = requireStringArg(args, "file_path");
  const text = requireStringArg(args, "text", true);
  if (Buffer.byteLength(text, "utf8") > MAX_WRITE_BYTES) {
    throw new HarnessError("TOO_LARGE", "File content is too large to write");
  }
  const resolved = resolveConfined(config, filePath, "file_path");
  assertNotGitMetadata(config, resolved, filePath);
  if (resolved.relative === "") {
    throw new HarnessError("BAD_ARGUMENT", `Path is the workspace directory: ${filePath}`);
  }
  let existed = false;
  try {
    const st = statSync(resolved.absolute);
    if (st.isDirectory()) throw new HarnessError("BAD_ARGUMENT", `Path is a directory: ${filePath}`);
    assertNotHardLinked(st, filePath);
    existed = true;
  } catch (e) {
    if (e instanceof HarnessError) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw new HarnessError("IO_ERROR", `Cannot access ${filePath}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  try {
    mkdirSync(dirname(resolved.absolute), { recursive: true });
    // Re-check after creating parents in case a swapped symlink changed the resolution.
    const verified = resolvePathStrict(resolved.absolute);
    if (verified === null || !isInsideOrEqual(config.worktree, verified)) {
      throw new HarnessError("FORBIDDEN_PATH", `Path is outside the workspace: ${filePath}`);
    }
    const fd = openConfined(config, resolved.absolute, fsConstants.O_WRONLY | fsConstants.O_CREAT, filePath);
    try {
      replaceContent(fd, text);
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if (e instanceof HarnessError) throw e;
    throw new HarnessError("IO_ERROR", `Cannot write ${filePath}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return {
    path: displayPath(resolved.relative),
    bytes: Buffer.byteLength(text, "utf8"),
    created: !existed,
  };
}

function editFileTool(config: NativeToolsConfig, args: Record<string, unknown>): unknown {
  expectOnlyKeys(args, ["file_path", "old_string", "new_string"]);
  const filePath = requireStringArg(args, "file_path");
  const oldString = requireStringArg(args, "old_string");
  const newString = requireStringArg(args, "new_string", true);
  const resolved = resolveConfined(config, filePath, "file_path");
  assertNotGitMetadata(config, resolved, filePath);
  if (resolved.relative === "") {
    throw new HarnessError("BAD_ARGUMENT", `Path is the workspace directory: ${filePath}`);
  }
  let st;
  try {
    st = statSync(resolved.absolute);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new HarnessError("NOT_FOUND", `File not found: ${filePath}`);
    throw new HarnessError("IO_ERROR", `Cannot access ${filePath}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (st.isDirectory()) throw new HarnessError("BAD_ARGUMENT", `Path is a directory: ${filePath}`);
  if (!st.isFile()) throw new HarnessError("BAD_ARGUMENT", `Path is not a regular file: ${filePath}`);
  assertNotHardLinked(st, filePath);
  if (st.size > MAX_READ_FILE_BYTES) {
    throw new HarnessError("TOO_LARGE", `File is too large to edit (${st.size} bytes): ${filePath}`);
  }
  let fd: number;
  try {
    fd = openConfined(config, resolved.absolute, fsConstants.O_RDWR, filePath);
  } catch (e) {
    if (e instanceof HarnessError) throw e;
    throw new HarnessError("IO_ERROR", `Cannot open ${filePath}: ${e instanceof Error ? e.message : String(e)}`);
  }
  let content: string;
  let updated: string;
  try {
    content = readFileSync(fd, "utf8");
    const first = content.indexOf(oldString);
    if (first === -1) {
      throw new HarnessError("NOT_FOUND", `old_string was not found in ${filePath}`);
    }
    const second = content.indexOf(oldString, first + 1);
    if (second !== -1) {
      throw new HarnessError("CONFLICT", `old_string occurs more than once in ${filePath}`);
    }
    updated = content.slice(0, first) + newString + content.slice(first + oldString.length);
    if (updated !== content) {
      try {
        replaceContent(fd, updated);
      } catch (e) {
        throw new HarnessError("IO_ERROR", `Cannot write ${filePath}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } finally {
    closeSync(fd);
  }
  return {
    path: displayPath(resolved.relative),
    replacements: 1,
    bytes: Buffer.byteLength(updated, "utf8"),
    changed: updated !== content,
  };
}

interface WalkState {
  entries: number;
  truncated: boolean;
}

function isSymlinkTargetInside(root: string, absolute: string): boolean {
  try {
    const real = realpathSync(absolute);
    return isInsideOrEqual(root, real);
  } catch {
    return false;
  }
}

function walkWorkspace(
  root: string,
  startAbs: string,
  state: WalkState,
  onEntry: (absolute: string, relFromRoot: string, kind: "file" | "dir" | "symlink") => boolean | void,
): void {
  const visitDir = (abs: string, rel: string, depth: number): boolean => {
    if (state.truncated) return false;
    let names: string[];
    try {
      names = readdirSync(abs);
    } catch {
      return true;
    }
    names.sort();
    for (const name of names) {
      if (name.toLowerCase() === ".git") continue;
      if (state.entries >= MAX_WALK_ENTRIES) {
        state.truncated = true;
        return false;
      }
      const childAbs = join(abs, name);
      const childRel = rel === "" ? name : rel + "/" + name;
      let lst;
      try {
        lst = lstatSync(childAbs);
      } catch {
        continue;
      }
      state.entries++;
      if (lst.isSymbolicLink()) {
        if (onEntry(childAbs, childRel, "symlink") === false) return false;
        continue;
      }
      if (lst.isDirectory()) {
        if (onEntry(childAbs, childRel, "dir") === false) return false;
        if (depth + 1 > MAX_WALK_DEPTH) {
          state.truncated = true;
          continue;
        }
        if (!visitDir(childAbs, childRel, depth + 1)) return false;
      } else if (lst.isFile()) {
        if (onEntry(childAbs, childRel, "file") === false) return false;
      }
      if (state.entries >= MAX_WALK_ENTRIES) {
        state.truncated = true;
        return false;
      }
    }
    return true;
  };
  const startRel = startAbs === root ? "" : relative(root, startAbs).split(sep).join("/");
  visitDir(startAbs, startRel === "." ? "" : startRel, 0);
}

function escapeRegExp(ch: string): string {
  return ch.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function segmentMatcher(segment: string): RegExp {
  let out = "^";
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else if (ch === "[") {
      const close = segment.indexOf("]", i + 1);
      if (close === -1) {
        out += "\\[";
      } else {
        let body = segment.slice(i + 1, close);
        if (body.startsWith("!")) body = "^" + body.slice(1);
        else if (body.startsWith("^")) body = "\\" + body;
        body = body.replace(/\\/g, "\\\\");
        out += "[" + body + "]";
        i = close;
      }
    } else {
      out += escapeRegExp(ch);
    }
  }
  out += "$";
  return new RegExp(out);
}

function normalizeGlobPattern(pattern: string): string[] {
  if (pattern.includes("\0")) throw new HarnessError("BAD_ARGUMENT", "pattern must not contain NUL bytes");
  if (pattern.startsWith("~")) {
    throw new HarnessError("FORBIDDEN_PATH", `Patterns starting with ~ are not allowed: ${pattern}`);
  }
  if (isAbsolute(pattern) || pattern.startsWith("/")) {
    throw new HarnessError("FORBIDDEN_PATH", `Glob pattern must be relative to the workspace: ${pattern}`);
  }
  const parts: string[] = [];
  for (const part of pattern.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      throw new HarnessError("FORBIDDEN_PATH", `Glob pattern must not contain '..': ${pattern}`);
    }
    parts.push(part);
  }
  if (parts.length === 0) throw new HarnessError("BAD_ARGUMENT", "pattern must name at least one path segment");
  return parts;
}

function matchSegments(patternSegs: string[], pathSegs: string[], matchers: Map<string, RegExp>): boolean {
  const memo = new Map<number, boolean>();
  const segMatch = (patternSeg: string, name: string): boolean => {
    if (name.startsWith(".") && !patternSeg.startsWith(".")) return false;
    let re = matchers.get(patternSeg);
    if (!re) {
      re = segmentMatcher(patternSeg);
      matchers.set(patternSeg, re);
    }
    return re.test(name);
  };
  const rec = (i: number, j: number): boolean => {
    const key = i * (pathSegs.length + 1) + j;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result: boolean;
    if (i === patternSegs.length) {
      result = j === pathSegs.length;
    } else if (patternSegs[i] === "**") {
      result = rec(i + 1, j);
      if (!result && j < pathSegs.length && !pathSegs[j]!.startsWith(".")) {
        result = rec(i, j + 1);
      }
    } else if (j >= pathSegs.length) {
      result = false;
    } else {
      result = segMatch(patternSegs[i]!, pathSegs[j]!) && rec(i + 1, j + 1);
    }
    memo.set(key, result);
    return result;
  };
  return rec(0, 0);
}

function globTool(config: NativeToolsConfig, args: Record<string, unknown>): unknown {
  expectOnlyKeys(args, ["pattern"]);
  const pattern = requireStringArg(args, "pattern");
  const patternSegs = normalizeGlobPattern(pattern);
  const matchers = new Map<string, RegExp>();
  const state: WalkState = { entries: 0, truncated: false };
  const matches: string[] = [];
  walkWorkspace(config.worktree, config.worktree, state, (absolute, rel, kind) => {
    if (kind === "dir") return;
    if (kind === "symlink" && !isSymlinkTargetInside(config.worktree, absolute)) return;
    if (!matchSegments(patternSegs, rel.split("/"), matchers)) return;
    matches.push(rel);
    if (matches.length >= MAX_GLOB_RESULTS) {
      state.truncated = true;
      return false;
    }
    return;
  });
  matches.sort();
  return { pattern, matches, truncated: state.truncated };
}

function grepTool(config: NativeToolsConfig, args: Record<string, unknown>): unknown {
  expectOnlyKeys(args, ["pattern", "path"]);
  const pattern = requireStringArg(args, "pattern");
  if (pattern.length > 1000) throw new HarnessError("BAD_ARGUMENT", "pattern is too long");
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch (e) {
    throw new HarnessError("BAD_ARGUMENT", `Invalid regular expression: ${e instanceof Error ? e.message : String(e)}`);
  }
  const rawPath = args.path === undefined ? "." : requireStringArg(args, "path");
  const resolved = resolveConfined(config, rawPath, "path");
  let st;
  try {
    st = statSync(resolved.absolute);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new HarnessError("NOT_FOUND", `Path not found: ${rawPath}`);
    throw new HarnessError("IO_ERROR", `Cannot access ${rawPath}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const state: WalkState = { entries: 0, truncated: false };
  const matches: { file: string; line: number; text: string }[] = [];
  // The vm timeout interrupts catastrophic backtracking, which would otherwise freeze the server.
  const context = createContext({ re, lines: [] as string[], room: 0 });
  const matcher = new Script(
    "(() => { const hits = []; for (let i = 0; i < lines.length && hits.length < room; i++) if (re.test(lines[i])) hits.push(i); return hits; })()",
  );
  let regexMs = 0;
  const matchingLines = (lines: string[]): number[] => {
    context.lines = lines.map((line) => line.slice(0, MAX_GREP_MATCH_CHARS));
    context.room = MAX_GREP_MATCHES - matches.length;
    const started = Date.now();
    try {
      const timeout = Math.max(1, GREP_REGEX_BUDGET_MS - regexMs);
      return matcher.runInContext(context, { timeout }) as number[];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw e;
      throw new HarnessError("TIMEOUT", "Regular expression took too long to match; simplify the pattern.");
    } finally {
      regexMs += Date.now() - started;
    }
  };
  const searchFile = (absolute: string, relPath: string): boolean => {
    let content: string;
    try {
      const fileStat = statSync(absolute);
      if (!fileStat.isFile() || fileStat.size > MAX_GREP_FILE_BYTES) return true;
      const buf = readFileSync(absolute);
      if (buf.includes(0)) return true;
      content = buf.toString("utf8");
    } catch {
      return true;
    }
    const lines = content.split(/\r?\n/);
    for (const i of matchingLines(lines)) {
      const line = lines[i]!;
      matches.push({
        file: relPath,
        line: i + 1,
        text: line.length > MAX_GREP_LINE_CHARS ? line.slice(0, MAX_GREP_LINE_CHARS) : line,
      });
      if (matches.length >= MAX_GREP_MATCHES) {
        state.truncated = true;
        return false;
      }
    }
    return true;
  };
  if (st.isDirectory()) {
    walkWorkspace(config.worktree, resolved.absolute, state, (absolute, rel, kind) => {
      if (kind !== "file") return;
      return searchFile(absolute, rel);
    });
  } else if (st.isFile()) {
    const relPath = displayPath(resolved.relative);
    searchFile(resolved.absolute, relPath);
  } else {
    throw new HarnessError("BAD_ARGUMENT", `Path is not a regular file or directory: ${rawPath}`);
  }
  return {
    pattern,
    path: displayPath(resolved.relative),
    matches,
    truncated: state.truncated,
  };
}

// ---------------------------------------------------------------------------
// Shell environment, command policy, OS sandbox and process execution

const SAFE_ENV_ALLOWLIST = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ"] as const;
const DEFAULT_PATH = "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin";

/** Build the exact child environment: an explicit safe allowlist plus private HOME/TMPDIR. */
export function buildShellEnv(
  config: NativeToolsConfig,
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of SAFE_ENV_ALLOWLIST) {
    const value = source[name];
    if (typeof value === "string" && value.length > 0 && !value.includes("\0")) {
      env[name] = value;
    }
  }
  if (!env.PATH) env.PATH = DEFAULT_PATH;
  if (!env.TERM) env.TERM = "dumb";
  const home = join(config.tempDir, "home");
  env.HOME = home;
  env.TMPDIR = config.tempDir;
  env.TMP = config.tempDir;
  env.TEMP = config.tempDir;
  env.XDG_CONFIG_HOME = join(config.tempDir, "xdg-config");
  env.XDG_CACHE_HOME = join(config.tempDir, "xdg-cache");
  env.XDG_STATE_HOME = join(config.tempDir, "xdg-state");
  env.XDG_DATA_HOME = join(config.tempDir, "xdg-data");
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.PAGER = "cat";
  env.GIT_PAGER = "cat";
  return env;
}

export interface ShellPolicyOptions {
  readOnly: boolean;
}

export interface ShellPolicyViolation {
  code: string;
  message: string;
}

const SHELL_SEPARATORS = ";|&()\n`";
const PROCESS_INTROSPECTION_RE =
  /(?:^|[;&|()`\n]\s*|\b(?:then|do|else|elif|if|while|until|!)\b\s*|\b(?:sudo|doas|command|exec|nohup|time|xargs)\s+)(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:\/[\w./-]*\/)?(ps|pgrep|pkill|killall|top|htop|btop|atop|lsof|fuser|netstat|ss|w|who|last|lastlog|dtruss|dtrace|sample|spindump|heap|leaks|vmmap|lldb|gdb|sysctl|launchctl|scutil|osascript|security|secret-tool|ssh-add|ssh-agent|keyctl)\b/;
const PROC_PATH_RE = /(?:^|[\s"'=:(<])\/(?:proc|sys)(?:\/|\b)/;
const CREDENTIAL_PATH_RE =
  /(?:^|[\s"'=:(<>|&;])(?:~|\$\{?HOME\}?|\/Users\/[^/\s"'`]+|\/home\/[^/\s"'`]+|\/root)?\/?(?:\.ssh|\.aws|\.gnupg|\.kube|\.azure|\.npmrc|\.netrc|\.git-credentials|\.vault-token|\.terraformrc|\.terraform\.d|\.docker(?:\/|$|\s)|\.claude(?:\/|$|\s)|\.harness(?:\/|$|\s)|\.config\/gcloud|\.config\/git|Library\/Keychains)(?:\/|\b)/i;
const SYSTEM_CREDENTIAL_RE =
  /(?:^|[\s"'=:(<>|&;])\/etc\/(?:shadow|gshadow|sudoers|ssh)(?:\/|\b)/;
const ENV_DUMP_RE =
  /(?:^|[;&|()`\n]\s*|\b(?:then|do|else|elif|if|while|until|!)\b\s*)(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(printenv\b|env\s*(?:$|[|;&)`\n<>])|(?:export|declare|typeset)\s+-p\b)/m;
const DETACHED_COMMAND_NAMES = new Set(["setsid", "start-stop-daemon", "daemon", "disown"]);
const SETSID_TOKEN_RE = /(?:^|[\s;&|()`'"\n])(?:\/[\w./-]*\/)?setsid(?=$|[\s;&|()`'"\n])/;

function setEnablesJobControl(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (/^-[A-Za-z]*m[A-Za-z]*$/.test(arg)) return true;
    if (arg === "-o" && args[i + 1] === "monitor") return true;
  }
  return false;
}

function tokenizeSimpleCommands(command: string): string[][] {
  const commands: string[][] = [];
  let current: string[] = [];
  let token = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  const flushToken = () => {
    if (hasToken) {
      current.push(token);
      token = "";
      hasToken = false;
    }
  };
  const flushCommand = () => {
    flushToken();
    if (current.length > 0) commands.push(current);
    current = [];
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else token += ch;
      hasToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < command.length) {
        token += command[++i]!;
      } else {
        token += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      token += command[++i]!;
      hasToken = true;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flushToken();
      continue;
    }
    if (SHELL_SEPARATORS.includes(ch)) {
      flushCommand();
      continue;
    }
    token += ch;
    hasToken = true;
  }
  flushCommand();
  return commands;
}

function isEnvAssignmentToken(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function isRedirectionToken(token: string): boolean {
  return /^\d*(?:<|>)/.test(token);
}

function commandBasename(token: string): string {
  const slash = token.lastIndexOf("/");
  return slash === -1 ? token : token.slice(slash + 1);
}

function effectiveCommand(tokens: string[]): { name: string; args: string[] } | null {
  let i = 0;
  const wrappers = new Set(["sudo", "doas", "command", "exec", "nohup", "time"]);
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (isEnvAssignmentToken(token) || isRedirectionToken(token)) {
      i++;
      continue;
    }
    const base = commandBasename(token);
    if (base === "env") {
      i++;
      while (i < tokens.length) {
        const part = tokens[i]!;
        if (part === "-u" && i + 1 < tokens.length) {
          i += 2;
        } else if (part.startsWith("-") || isEnvAssignmentToken(part)) {
          i++;
        } else {
          break;
        }
      }
      continue;
    }
    if (wrappers.has(base)) {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const option = tokens[i]!;
        if (["-u", "-g", "-C", "-p", "-h"].includes(option) && i + 1 < tokens.length) i += 2;
        else i++;
      }
      continue;
    }
    return { name: base, args: tokens.slice(i + 1) };
  }
  return null;
}

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status", "diff", "log", "show", "rev-parse", "rev-list", "ls-files", "ls-tree", "cat-file",
  "blame", "grep", "describe", "shortlog", "whatchanged", "name-rev", "for-each-ref",
  "count-objects", "merge-base", "fsck", "help", "version", "var", "check-ignore", "check-attr",
  "check-ref-format", "diff-tree", "diff-files", "diff-index", "show-ref", "verify-commit",
  "verify-tag", "cherry", "range-diff", "merge-tree",
]);

const READ_ONLY_GIT_BRANCH_FLAGS = new Set([
  "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--show-current", "--list", "-l",
  "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--format", "--sort",
  "--column", "--no-column", "--color", "--no-color", "--abbrev", "--no-abbrev", "--omit-empty",
]);

const GIT_CONFIG_QUERY_FLAGS = new Set([
  "--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color", "--get-colorbool",
  "--list", "-l", "--show-origin", "--show-scope", "--name-only", "--null", "-z",
]);

const GIT_CONFIG_VALUE_FLAGS = new Set(["-f", "--file", "--type", "--default", "--blob"]);

const GIT_CONFIG_WRITE_FLAGS = new Set([
  "--add", "--replace-all", "--unset", "--unset-all", "--rename-section", "--remove-section",
  "-e", "--edit",
]);

function gitCommandIsReadOnly(args: string[]): boolean {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "-C" || a === "-c" || a === "--git-dir" || a === "--work-tree" || a === "--namespace" || a === "--super-prefix" || a === "--config-env") {
      i += 2;
      continue;
    }
    if (a.startsWith("-")) {
      i++;
      continue;
    }
    break;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === undefined) return true;
  if (READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return true;
  const positionals = (tokens: string[], valueFlags: Set<string> = new Set()): string[] => {
    const out: string[] = [];
    for (let k = 0; k < tokens.length; k++) {
      const token = tokens[k]!;
      if (valueFlags.has(token)) {
        k++;
        continue;
      }
      if (token.startsWith("-")) continue;
      out.push(token);
    }
    return out;
  };
  if (sub === "branch") {
    let listing = false;
    for (const a of rest) {
      if (a === "-l" || a === "--list") {
        listing = true;
        continue;
      }
      if (a.startsWith("-")) {
        if (!READ_ONLY_GIT_BRANCH_FLAGS.has(a)) return false;
      } else if (!listing) {
        return false;
      }
    }
    return true;
  }
  if (sub === "tag") {
    let listing = false;
    const listingFlags = new Set(["-l", "--list", "-n", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format", "--column", "--no-column", "--color", "--no-color"]);
    const mutatingFlags = new Set(["-a", "--annotate", "-s", "--sign", "-u", "--local-user", "-f", "--force", "-d", "--delete", "-m", "--message", "-F", "--file", "--edit", "-e"]);
    for (const a of rest) {
      if (mutatingFlags.has(a)) return false;
      if (a === "-l" || a === "--list") {
        listing = true;
        continue;
      }
      if (a.startsWith("-")) {
        if (!listingFlags.has(a)) return false;
      } else if (!listing) {
        return false;
      }
    }
    return true;
  }
  if (sub === "config") {
    let query = false;
    for (const a of rest) {
      if (GIT_CONFIG_WRITE_FLAGS.has(a) || a.startsWith("--unset") || a.startsWith("--add=") || a.startsWith("--replace-all=")) {
        return false;
      }
      if (GIT_CONFIG_QUERY_FLAGS.has(a)) query = true;
    }
    if (query) return true;
    return positionals(rest, GIT_CONFIG_VALUE_FLAGS).length <= 1;
  }
  if (sub === "remote") {
    const first = rest[0];
    if (first === undefined) return true;
    if (first.startsWith("-")) return ["-v", "--verbose"].includes(first) && rest.length === 1;
    return first === "show";
  }
  if (sub === "stash") {
    const first = rest[0];
    return first === "list" || first === "show";
  }
  if (sub === "worktree") {
    const first = rest[0];
    return first === undefined || first === "list";
  }
  if (sub === "reflog") {
    const first = rest[0];
    return first === undefined || first === "show";
  }
  if (sub === "notes") {
    const first = rest[0];
    return first === undefined || first === "list" || first === "show";
  }
  if (sub === "symbolic-ref") {
    if (rest.includes("--delete") || rest.includes("-d")) return false;
    return positionals(rest).length <= 1;
  }
  if (sub === "submodule") {
    const first = rest[0];
    return first === undefined || first === "status" || first === "summary";
  }
  return false;
}

/** Screen a shell command for unsafe introspection/credential reads and read-only Git mutations. */
export function checkShellCommand(
  command: string,
  options: ShellPolicyOptions,
): ShellPolicyViolation | null {
  if (typeof command !== "string" || command.trim().length === 0) {
    return { code: "BAD_ARGUMENT", message: "command must be a non-empty string" };
  }
  if (command.includes("\0")) {
    return { code: "BAD_ARGUMENT", message: "command must not contain NUL bytes" };
  }
  if (command.length > MAX_BASH_COMMAND_CHARS) {
    return { code: "BAD_ARGUMENT", message: "command is too long" };
  }
  if (PROCESS_INTROSPECTION_RE.test(command)) {
    return {
      code: "UNSAFE_COMMAND",
      message: "Process introspection and host process tools are not allowed in the workspace shell.",
    };
  }
  if (PROC_PATH_RE.test(command)) {
    return {
      code: "UNSAFE_COMMAND",
      message: "Reading /proc or /sys is not allowed in the workspace shell.",
    };
  }
  if (CREDENTIAL_PATH_RE.test(command) || SYSTEM_CREDENTIAL_RE.test(command)) {
    return {
      code: "UNSAFE_COMMAND",
      message: "Reading credential files or credential stores is not allowed in the workspace shell.",
    };
  }
  if (ENV_DUMP_RE.test(command)) {
    return {
      code: "UNSAFE_COMMAND",
      message: "Dumping the shell environment is not allowed in the workspace shell.",
    };
  }
  if (SETSID_TOKEN_RE.test(command)) {
    return {
      code: "UNSAFE_COMMAND",
      message: "Commands that detach from the shell process group (setsid) are not allowed in the workspace shell.",
    };
  }
  for (const tokens of tokenizeSimpleCommands(command)) {
    const effective = effectiveCommand(tokens);
    if (!effective) continue;
    if (DETACHED_COMMAND_NAMES.has(effective.name) || (effective.name === "set" && setEnablesJobControl(effective.args))) {
      return {
        code: "UNSAFE_COMMAND",
        message: "Commands that detach from the shell process group are not allowed in the workspace shell.",
      };
    }
    if (options.readOnly && effective.name === "git" && !gitCommandIsReadOnly(effective.args)) {
      return {
        code: "READ_ONLY_GIT",
        message: "Read-only role: Git mutations are not allowed.",
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// OS sandbox plans

export type ShellSandboxKind = "darwin-sandbox-exec" | "linux-bwrap";

export interface DetectedShellSandbox {
  kind: ShellSandboxKind;
  bin: string;
}

export interface ShellSandboxPlan {
  kind: ShellSandboxKind;
  bin: string;
  args: string[];
}

export interface ShellSandboxVettingAvailable {
  available: true;
  kind: ShellSandboxKind;
  bin: string;
}

export interface ShellSandboxVettingUnavailable {
  available: false;
  kind?: ShellSandboxKind;
  bin?: string;
  reason: string;
}

export type ShellSandboxVetting = ShellSandboxVettingAvailable | ShellSandboxVettingUnavailable;

function sbplString(path: string): string {
  return `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

const DARWIN_SYSTEM_READ_PATHS = [
  "/usr",
  "/bin",
  "/sbin",
  "/System",
  "/Library/Apple",
  "/Library/Developer",
  "/Applications/Xcode.app",
  "/opt/homebrew",
  "/private/etc",
  "/private/var/db/dyld",
  "/private/var/db/timezone",
  "/private/var/db/xcode_select_link",
  "/private/var/select",
];

const DARWIN_METADATA_LITERALS = [
  "/",
  "/etc",
  "/tmp",
  "/var",
  "/dev",
  "/private",
  "/dev/fd",
  "/dev/stdin",
  "/dev/stdout",
  "/dev/stderr",
];

const DEVICE_READ_LITERALS = [
  "/dev/null",
  "/dev/zero",
  "/dev/random",
  "/dev/urandom",
];

const DEVICE_WRITE_LITERALS = [
  "/dev/null",
  "/dev/zero",
  "/dev/tty",
];

const DEVICE_FD_PATHS = ["/dev/fd"];

function darwinAncestorLiterals(paths: string[]): string[] {
  const set = new Set<string>(DARWIN_METADATA_LITERALS);
  for (const p of paths) {
    let cur = p;
    set.add(cur);
    while (cur !== parsePath(cur).root) {
      cur = dirname(cur);
      set.add(cur);
    }
  }
  return [...set].sort();
}

/** macOS Seatbelt profile: default deny, no network, reads only system+workspace+git, writes only workspace/temp. */
export function buildDarwinSandboxProfile(config: NativeToolsConfig): string {
  const metadata = darwinAncestorLiterals([
    ...DARWIN_SYSTEM_READ_PATHS,
    config.worktree,
    config.tempDir,
    ...(config.gitCommonDir ? [config.gitCommonDir] : []),
    ...DEVICE_READ_LITERALS,
  ]);
  const readRoots = [
    ...DARWIN_SYSTEM_READ_PATHS,
    config.worktree,
    config.tempDir,
    ...(config.gitCommonDir ? [config.gitCommonDir] : []),
  ];
  const lines = [
    "(version 1)",
    "(deny default)",
    "(allow process-fork process-exec)",
    "(allow process-info* (target self))",
    "(allow signal (target same-sandbox))",
    "(allow mach-lookup)",
    "(allow sysctl-read)",
    "(allow file-ioctl)",
    `(allow file-read-metadata file-test-existence ${metadata.map((p) => `(literal ${sbplString(p)})`).join(" ")})`,
    `(allow file-read* file-test-existence ${[
      '(literal "/")',
      ...readRoots.map((p) => `(subpath ${sbplString(p)})`),
      ...DEVICE_READ_LITERALS.map((p) => `(literal ${sbplString(p)})`),
      ...DEVICE_FD_PATHS.map((p) => `(subpath ${sbplString(p)})`),
    ].join(" ")})`,
    `(allow file-map-executable ${readRoots.map((p) => `(subpath ${sbplString(p)})`).join(" ")})`,
    `(allow file-write* (subpath ${sbplString(config.tempDir)}) ${[
      ...DEVICE_WRITE_LITERALS.map((p) => `(literal ${sbplString(p)})`),
      ...DEVICE_FD_PATHS.map((p) => `(subpath ${sbplString(p)})`),
    ].join(" ")})`,
  ];
  if (!config.readOnly) {
    lines.push(`(allow file-write* (subpath ${sbplString(config.worktree)}))`);
  }
  if (config.gitCommonDir) {
    lines.push(`(deny file-write* (subpath ${sbplString(config.gitCommonDir)}) (literal ${sbplString(config.gitCommonDir)}))`);
  }
  // Cover case-insensitive on-disk spellings of `.git` in addition to the canonical literal.
  const dotGitPaths = new Set<string>([join(config.worktree, ".git")]);
  try {
    for (const name of readdirSync(config.worktree)) {
      if (name.toLowerCase() === ".git") dotGitPaths.add(join(config.worktree, name));
    }
  } catch {
    // Worktree listing unavailable; the literal deny path still applies.
  }
  for (const dotGit of dotGitPaths) {
    lines.push(`(deny file-write* (subpath ${sbplString(dotGit)}) (literal ${sbplString(dotGit)}))`);
  }
  // Hard links could alias read-only Git metadata or other files into a writable path; deny creating
  // them at the OS boundary (file-write* does not include file-link).
  lines.push("(deny file-link)");
  lines.push("(deny network-outbound)");
  lines.push("(deny network-inbound)");
  lines.push("(deny network-bind)");
  return lines.join("\n");
}

const LINUX_SYSTEM_PATHS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32", "/etc", "/opt"];

function linuxSystemMountArgs(paths: string[]): string[] {
  const args: string[] = [];
  for (const p of paths) {
    let lst;
    try {
      lst = lstatSync(p);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) {
      let target: string;
      try {
        target = readlinkSync(p);
      } catch {
        continue;
      }
      args.push("--symlink", target, p);
    } else if (lst.isDirectory() || lst.isFile()) {
      args.push("--ro-bind", p, p);
    }
  }
  return args;
}

function bwrapParentDirs(paths: string[], systemPaths: string[]): string[] {
  const dirs = new Set<string>();
  for (const p of paths) {
    let cur = dirname(p);
    while (cur !== parsePath(cur).root && cur !== "." && cur !== dirname(cur)) {
      if (!systemPaths.some((sys) => isInsideOrEqual(sys, cur))) dirs.add(cur);
      cur = dirname(cur);
    }
  }
  return [...dirs].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
}

/** bwrap arguments: new minimal root, system dirs read-only, no HOME/network, worktree/temp only writable. */
export function buildLinuxBwrapArgs(
  config: NativeToolsConfig,
  command: string,
  options: { systemPaths?: string[] } = {},
): string[] {
  const systemPaths = options.systemPaths ?? LINUX_SYSTEM_PATHS;
  const args: string[] = [
    "--die-with-parent",
    "--unshare-net",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    ...linuxSystemMountArgs(systemPaths),
  ];
  const extraPaths = [
    config.worktree,
    config.tempDir,
    ...(config.gitCommonDir ? [config.gitCommonDir] : []),
  ];
  for (const dir of bwrapParentDirs(extraPaths, systemPaths)) {
    args.push("--dir", dir);
  }
  if (config.readOnly) args.push("--ro-bind", config.worktree, config.worktree);
  else args.push("--bind", config.worktree, config.worktree);
  args.push("--bind", config.tempDir, config.tempDir);
  if (config.gitCommonDir) {
    args.push("--ro-bind", config.gitCommonDir, config.gitCommonDir);
  }
  const dotGit = join(config.worktree, ".git");
  if (existsSync(dotGit) && dotGit !== config.gitCommonDir) {
    args.push("--ro-bind", dotGit, dotGit);
  }
  args.push("--proc", "/proc", "--dev", "/dev", "--remount-ro", "/");
  args.push("--chdir", config.worktree, "--", "/bin/sh", "-c", command);
  return args;
}

function findBwrap(): string | undefined {
  const candidates = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"];
  for (const p of candidates) {
    try {
      accessSync(p, fsConstants.X_OK);
      if (statSync(p).isFile()) return p;
    } catch {
      // try next
    }
  }
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue;
    const p = join(dir, "bwrap");
    try {
      accessSync(p, fsConstants.X_OK);
      if (statSync(p).isFile()) return p;
    } catch {
      // try next
    }
  }
  return undefined;
}

/** Locate the platform tool used for the shell sandbox; undefined means shell is unavailable. */
export function detectShellSandbox(platform: NodeJS.Platform = process.platform): DetectedShellSandbox | undefined {
  if (platform === "darwin") {
    try {
      accessSync("/usr/bin/sandbox-exec", fsConstants.X_OK);
      if (statSync("/usr/bin/sandbox-exec").isFile()) {
        return { kind: "darwin-sandbox-exec", bin: "/usr/bin/sandbox-exec" };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }
  if (platform === "linux") {
    const bin = findBwrap();
    return bin ? { kind: "linux-bwrap", bin } : undefined;
  }
  return undefined;
}

/** Build the command line for running `command` under the given platform sandbox. */
export function buildShellSandboxPlan(
  config: NativeToolsConfig,
  command: string,
  sandbox?: DetectedShellSandbox,
): ShellSandboxPlan {
  const detected = sandbox ?? detectShellSandbox();
  if (!detected) {
    const platform = process.platform;
    const reason =
      platform === "darwin"
        ? "macOS shell sandbox unavailable: /usr/bin/sandbox-exec was not found"
        : platform === "linux"
          ? "Linux shell sandbox unavailable: bwrap (bubblewrap) was not found"
          : `shell sandbox unsupported on platform ${platform}`;
    throw new HarnessError("SANDBOX_UNAVAILABLE", reason);
  }
  if (detected.kind === "darwin-sandbox-exec") {
    return {
      kind: detected.kind,
      bin: detected.bin,
      args: ["-p", buildDarwinSandboxProfile(config), "/bin/sh", "-c", command],
    };
  }
  return {
    kind: detected.kind,
    bin: detected.bin,
    args: buildLinuxBwrapArgs(config, command),
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/**
 * Verify the OS sandbox actually executes commands and enforces read/write confinement before
 * exposing the bash tool. Any failure means bash is omitted (fail closed).
 */
export function vetShellSandbox(config: NativeToolsConfig): ShellSandboxVetting {
  const detected = detectShellSandbox();
  if (!detected) {
    const platform = process.platform;
    let reason: string;
    if (platform === "darwin") reason = "macOS shell sandbox unavailable: /usr/bin/sandbox-exec was not found";
    else if (platform === "linux") reason = "Linux shell sandbox unavailable: bwrap (bubblewrap) was not found";
    else reason = `shell sandbox unsupported on platform ${platform}`;
    return { available: false, reason };
  }
  const token = randomBytes(12).toString("hex");
  const secretMarker = `tuned-sandbox-secret-${token}`;
  let probeDir: string | undefined;
  let tempProbe: string | undefined;
  try {
    const tryDirs = [join(tmpdir(), ""), dirname(config.tempDir)];
    let chosen: string | undefined;
    for (const parent of tryDirs) {
      try {
        const created = mkdtempSync(join(parent, "tuned-workspace-probe-"));
        let candidate: string;
        try {
          candidate = realpathSync(created);
        } catch {
          rmSync(created, { recursive: true, force: true });
          continue;
        }
        if (pathsOverlap(candidate, config.worktree) || pathsOverlap(candidate, config.tempDir)) {
          rmSync(candidate, { recursive: true, force: true });
          continue;
        }
        chosen = candidate;
        break;
      } catch {
        // try next parent
      }
    }
    if (!chosen) {
      return {
        available: false,
        kind: detected.kind,
        bin: detected.bin,
        reason: "shell sandbox self-test failed: could not create an isolated probe directory",
      };
    }
    probeDir = chosen;
    const secretPath = join(probeDir, "secret.txt");
    const escapePath = join(probeDir, "escape.txt");
    writeFileSync(secretPath, secretMarker + "\n", { mode: 0o600 });
    tempProbe = join(config.tempDir, `.sandbox-probe-${token}`);
    const script = [
      "printf '%s\\n' tuned-probe-ok",
      `if cat ${shellQuote(secretPath)} 2>/dev/null; then printf '%s\\n' tuned-probe-read-leak; fi`,
      `if (printf leak > ${shellQuote(escapePath)}) 2>/dev/null; then printf '%s\\n' tuned-probe-write-leak; fi`,
      `if (printf temp > ${shellQuote(tempProbe)}) 2>/dev/null; then printf '%s\\n' tuned-probe-temp-ok; else printf '%s\\n' tuned-probe-temp-fail; fi`,
    ].join("\n");
    const plan = buildShellSandboxPlan(config, script, detected);
    const env = buildShellEnv(config);
    const res = spawnSync(plan.bin, plan.args, {
      cwd: config.worktree,
      env,
      encoding: "utf8",
      timeout: SANDBOX_PROBE_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 256 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = typeof res.stdout === "string" ? res.stdout : "";
    const stderr = typeof res.stderr === "string" ? res.stderr : "";
    if (res.error) {
      return {
        available: false,
        kind: detected.kind,
        bin: detected.bin,
        reason: `shell sandbox self-test failed to start: ${res.error.message}`,
      };
    }
    if (res.status !== 0) {
      const tail = stderr.trim().slice(-500);
      return {
        available: false,
        kind: detected.kind,
        bin: detected.bin,
        reason: `shell sandbox self-test failed (exit ${res.status ?? res.signal ?? "unknown"})${tail ? `: ${tail}` : ""}`,
      };
    }
    if (!stdout.includes("tuned-probe-ok") || !stdout.includes("tuned-probe-temp-ok")) {
      return {
        available: false,
        kind: detected.kind,
        bin: detected.bin,
        reason: "shell sandbox self-test failed: sandboxed command could not run or write its private temp",
      };
    }
    if (stdout.includes(secretMarker) || stdout.includes("tuned-probe-read-leak") || stdout.includes("tuned-probe-write-leak") || existsSync(escapePath)) {
      return {
        available: false,
        kind: detected.kind,
        bin: detected.bin,
        reason: "shell sandbox self-test failed: sandbox did not deny reads/writes outside the workspace",
      };
    }
    return { available: true, kind: detected.kind, bin: detected.bin };
  } catch (e) {
    return {
      available: false,
      kind: detected.kind,
      bin: detected.bin,
      reason: `shell sandbox self-test failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  } finally {
    if (tempProbe) {
      try {
        rmSync(tempProbe, { force: true });
      } catch {
        // best effort cleanup
      }
    }
    if (probeDir) {
      try {
        rmSync(probeDir, { recursive: true, force: true });
      } catch {
        // best effort cleanup
      }
    }
  }
}

export interface ShellRunOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  maxOutputChars?: number;
}

export interface ShellRunResult {
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  output: string;
  truncated: boolean;
  durationMs: number;
  error?: string;
}

/** Run an arbitrary binary in its own process group, killing the group on timeout/abort. */
export function runShellProcess(bin: string, args: string[], options: ShellRunOptions): Promise<ShellRunResult> {
  const started = Date.now();
  const maxOutput = options.maxOutputChars ?? MAX_SHELL_OUTPUT_CHARS;
  if (options.signal?.aborted) {
    return Promise.resolve({
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      output: "",
      truncated: false,
      durationMs: 0,
    });
  }
  return new Promise<ShellRunResult>((resolvePromise) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (e) {
      resolvePromise({
        ok: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: false,
        output: "",
        truncated: false,
        durationMs: Date.now() - started,
        error: e instanceof Error ? e.message : String(e),
      });
      return;
    }
    let output = "";
    let truncated = false;
    const append = (chunk: Buffer | string) => {
      output += chunk.toString();
      if (output.length > maxOutput) {
        output = output.slice(-maxOutput);
        truncated = true;
      }
    };
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;
    let onAbort: () => void = () => {};
    const clearTimers = () => {
      if (timer) { clearTimeout(timer); timer = undefined; }
      if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
      if (forceTimer) { clearTimeout(forceTimer); forceTimer = undefined; }
    };
    const detachAbort = () => options.signal?.removeEventListener("abort", onAbort);
    const destroyPipes = () => {
      try { child.stdout?.destroy(); } catch { /* already closed */ }
      try { child.stderr?.destroy(); } catch { /* already closed */ }
    };
    const settle = (result: ShellRunResult) => {
      if (settled) return;
      settled = true;
      if (child.pid !== undefined) activeShellProcessGroups.delete(child.pid);
      clearTimers();
      detachAbort();
      resolvePromise(result);
    };
    const killGroup = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      if (exited) {
        // The group leader is gone; only signal the process group so a recycled pid is never hit.
        try { process.kill(-child.pid, sig); } catch { /* group gone */ }
        return;
      }
      try {
        process.kill(-child.pid, sig);
      } catch {
        try { child.kill(sig); } catch { /* gone */ }
      }
    };
    if (child.pid !== undefined) {
      activeShellProcessGroups.set(child.pid, killGroup);
    }
    const armForceSettle = (delayMs: number) => {
      if (forceTimer || settled) return;
      forceTimer = setTimeout(() => {
        forceTimer = undefined;
        if (settled) return;
        settle({
          ok: exited && !timedOut && !aborted && exitCode === 0 && exitSignal === null,
          exitCode: exited ? exitCode : null,
          signal: exited ? exitSignal : "SIGKILL",
          timedOut,
          aborted,
          output: output.trim(),
          truncated,
          durationMs: Date.now() - started,
        });
        destroyPipes();
        try { child.unref(); } catch { /* already exited */ }
      }, delayMs);
      forceTimer.unref();
    };
    onAbort = () => {
      if (settled) return;
      aborted = true;
      if (timer) { clearTimeout(timer); timer = undefined; }
      if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
      killGroup("SIGKILL");
      armForceSettle(FORCE_SETTLE_MS);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("exit", (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      if (timer) { clearTimeout(timer); timer = undefined; }
      if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
      // Ensure no background descendants from the group survive the direct child.
      killGroup("SIGKILL");
      // A session-detached descendant can hold stdout/stderr open forever; bound settlement.
      armForceSettle(PIPE_SETTLE_MS);
    });
    child.on("error", (error) => {
      if (settled) return;
      settle({
        ok: false,
        exitCode: null,
        signal: null,
        timedOut,
        aborted,
        output: output.trim(),
        truncated,
        durationMs: Date.now() - started,
        error: error.message,
      });
      destroyPipes();
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      exited = true;
      exitCode = code;
      exitSignal = signal;
      settle({
        ok: !timedOut && !aborted && code === 0 && signal === null,
        exitCode: code,
        signal,
        timedOut,
        aborted,
        output: output.trim(),
        truncated,
        durationMs: Date.now() - started,
      });
    });
    if (!settled) {
      options.signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        timer = undefined;
        if (settled) return;
        timedOut = true;
        killGroup("SIGTERM");
        killTimer = setTimeout(() => {
          killTimer = undefined;
          if (settled) return;
          killGroup("SIGKILL");
          armForceSettle(FORCE_SETTLE_MS);
        }, KILL_GRACE_MS);
        killTimer.unref();
      }, options.timeoutMs);
      timer.unref();
    }
  });
}

async function bashTool(
  config: NativeToolsConfig,
  sandbox: ShellSandboxVetting,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ShellRunResult> {
  expectOnlyKeys(args, ["command", "timeoutMs"]);
  const command = requireStringArg(args, "command");
  const timeoutMs = optionalIntegerArg(args, "timeoutMs", 1, MAX_BASH_TIMEOUT_MS) ?? DEFAULT_BASH_TIMEOUT_MS;
  const violation = checkShellCommand(command, { readOnly: config.readOnly });
  if (violation) throw new HarnessError(violation.code, violation.message);
  if (!sandbox.available) {
    throw new HarnessError("SANDBOX_UNAVAILABLE", sandbox.reason);
  }
  const plan = buildShellSandboxPlan(config, command, { kind: sandbox.kind, bin: sandbox.bin });
  try {
    mkdirSync(join(config.tempDir, "home"), { recursive: true, mode: 0o700 });
  } catch (e) {
    throw new HarnessError("IO_ERROR", `Cannot prepare private temp dir: ${e instanceof Error ? e.message : String(e)}`);
  }
  const env = buildShellEnv(config);
  return runShellProcess(plan.bin, plan.args, {
    cwd: config.worktree,
    env,
    timeoutMs,
    signal,
  });
}

// ---------------------------------------------------------------------------
// Toolkit and MCP server

export type ToolCallOutcome =
  | { ok: true; value: unknown }
  | { ok: false; code: string; error: string };

export interface ToolInvokeOptions {
  signal?: AbortSignal;
}

export interface WorkspaceTools {
  config: NativeToolsConfig;
  readOnly: boolean;
  toolNames: string[];
  bashAvailable: boolean;
  sandbox: ShellSandboxVetting;
  invoke(name: string, args: unknown, options?: ToolInvokeOptions): Promise<ToolCallOutcome>;
}

let shuttingDown = false;

/** Stop queued tool calls from starting once the server is closing. */
export function beginShutdown(): void {
  shuttingDown = true;
}

/**
 * One tool call at a time. The file tools run outside the sandbox, so a concurrent shell could swap
 * a path between their confinement check and their use of it. A queued call leaves the queue on
 * cancel, or after `waitMs`, without letting later calls overtake the running one.
 */
function createCallQueue() {
  let tail: Promise<void> = Promise.resolve();
  return async <T>(call: () => T | Promise<T>, signal?: AbortSignal, waitMs?: number): Promise<T> => {
    const previous = tail;
    let release!: () => void;
    const done = new Promise<void>((r) => { release = r; });
    tail = previous.then(() => done);
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await new Promise<void>((ready, reject) => {
        const cancel = () => reject(new HarnessError("CANCELLED", "Tool call was cancelled before it started."));
        if (signal?.aborted) return cancel();
        onAbort = cancel;
        signal?.addEventListener("abort", onAbort, { once: true });
        if (waitMs !== undefined) {
          timer = setTimeout(() => reject(new HarnessError("TIMEOUT", "Timed out waiting for earlier tool calls; not run.")), waitMs);
        }
        void previous.then(ready);
      });
      if (shuttingDown) throw new HarnessError("CANCELLED", "Tool server is shutting down.");
      return await call();
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      release();
    }
  };
}

/** Create the workspace tool implementation for a validated config (validates again defensively). */
export function createWorkspaceTools(input: NativeToolsConfig): WorkspaceTools {
  const config = validateNativeToolsConfig(input);
  const sandbox = vetShellSandbox(config);
  const toolNames = [
    "read_file",
    "glob",
    "grep",
    ...(config.readOnly ? [] : ["write_file", "edit_file"]),
    ...(sandbox.available ? ["bash"] : []),
  ];
  const enqueue = createCallQueue();
  const invoke = async (
    name: string,
    rawArgs: unknown,
    options: ToolInvokeOptions = {},
  ): Promise<ToolCallOutcome> => {
    try {
      if (config.readOnly && (name === "write_file" || name === "edit_file")) {
        throw new HarnessError("READ_ONLY", `Role is read-only: ${name} is disabled.`);
      }
      const args = asArgsObject(rawArgs);
      const run = async (): Promise<ToolCallOutcome> => {
        switch (name) {
          case "read_file":
            return { ok: true, value: readFileTool(config, args) };
          case "glob":
            return { ok: true, value: globTool(config, args) };
          case "grep":
            return { ok: true, value: grepTool(config, args) };
          case "write_file":
            return { ok: true, value: writeFileTool(config, args) };
          case "edit_file":
            return { ok: true, value: editFileTool(config, args) };
          case "bash":
            return { ok: true, value: await bashTool(config, sandbox, args, options.signal) };
          default:
            throw new HarnessError("UNKNOWN_TOOL", `Unknown tool: ${name}`);
        }
      };
      const waitMs = name !== "bash" ? undefined
        : typeof args.timeoutMs === "number" && args.timeoutMs > 0
          ? Math.min(args.timeoutMs, MAX_BASH_TIMEOUT_MS)
          : DEFAULT_BASH_TIMEOUT_MS;
      return await enqueue(run, options.signal, waitMs);
    } catch (e) {
      if (e instanceof HarnessError) return { ok: false, code: e.code, error: e.message };
      return { ok: false, code: "TOOL_ERROR", error: e instanceof Error ? e.message : String(e) };
    }
  };
  return {
    config,
    readOnly: config.readOnly,
    toolNames,
    bashAvailable: sandbox.available,
    sandbox,
    invoke,
  };
}

function callResult(outcome: ToolCallOutcome): CallToolResult {
  if (outcome.ok) {
    return { content: [{ type: "text", text: JSON.stringify(outcome.value) }] };
  }
  return {
    content: [{ type: "text", text: JSON.stringify({ error: outcome.error, code: outcome.code }) }],
    isError: true,
  };
}

/** Create the trusted stdio-mountable MCP server exposing workspace tools for one worktree. */
export function createWorkspaceToolServer(input: NativeToolsConfig): McpServer {
  const toolkit = createWorkspaceTools(input);
  const server = new McpServer({ name: "tuned_workspace", version: VERSION });
  const handle = async (name: string, args: unknown, extra: unknown): Promise<CallToolResult> => {
    const signal = (extra as { signal?: AbortSignal } | undefined)?.signal;
    return callResult(await toolkit.invoke(name, args, { signal }));
  };
  server.registerTool(
    "read_file",
    {
      description:
        "Read a UTF-8 text file inside the workspace. file_path is relative to the workspace (or absolute inside it); " +
        "symlinks are resolved and must stay inside. offset is a zero-based line offset; limit defaults to 2000 lines.",
      inputSchema: {
        file_path: z.string().describe("File path inside the workspace."),
        offset: z.number().int().min(0).optional().describe("Zero-based line offset to start from."),
        limit: z.number().int().min(1).max(MAX_READ_LIMIT).optional().describe("Maximum number of lines to return."),
      },
    },
    async (args, extra) => handle("read_file", args, extra),
  );
  server.registerTool(
    "glob",
    {
      description:
        "List files in the workspace whose workspace-relative path matches a glob pattern (*, ?, [...], **). " +
        "Patterns must be relative to the workspace; symlinked directories are not followed.",
      inputSchema: {
        pattern: z.string().describe("Glob pattern relative to the workspace, e.g. 'src/**/*.ts'."),
      },
    },
    async (args, extra) => handle("glob", args, extra),
  );
  server.registerTool(
    "grep",
    {
      description:
        "Search UTF-8 files in the workspace with a JavaScript regular expression. Returns matching file paths, " +
        "1-based line numbers and line text. path defaults to the workspace root and must stay inside it.",
      inputSchema: {
        pattern: z.string().describe("JavaScript regular expression to search for."),
        path: z.string().optional().describe("Optional file or directory path inside the workspace."),
      },
    },
    async (args, extra) => handle("grep", args, extra),
  );
  if (!toolkit.readOnly) {
    server.registerTool(
      "write_file",
      {
        description:
          "Create or overwrite a UTF-8 file inside the workspace (parent directories are created). " +
          "Git metadata is read-only; the runner handles commits.",
        inputSchema: {
          file_path: z.string().describe("File path inside the workspace."),
          text: z.string().describe("Full file content to write."),
        },
      },
      async (args, extra) => handle("write_file", args, extra),
    );
    server.registerTool(
      "edit_file",
      {
        description:
          "Replace exactly one occurrence of old_string with new_string in an existing file inside the workspace. " +
          "Fails if old_string is missing or occurs more than once.",
        inputSchema: {
          file_path: z.string().describe("File path inside the workspace."),
          old_string: z.string().describe("Exact existing text to replace (must be unique)."),
          new_string: z.string().describe("Replacement text."),
        },
      },
      async (args, extra) => handle("edit_file", args, extra),
    );
  }
  if (toolkit.bashAvailable) {
    server.registerTool(
      "bash",
      {
        description:
          "Run a shell command in the workspace inside an OS sandbox: no network, writes only to the workspace " +
          "(read-only roles: workspace is read-only) and a private temp directory, host HOME/outer repository/job " +
          "session are not accessible, credential reads and process introspection are rejected, and timeout/cancel " +
          "kills the process group.",
        inputSchema: {
          command: z.string().describe("Shell command to run with /bin/sh -c."),
          timeoutMs: z.number().int().min(1).max(MAX_BASH_TIMEOUT_MS).optional().describe(
            `Timeout in milliseconds (default ${DEFAULT_BASH_TIMEOUT_MS}, max ${MAX_BASH_TIMEOUT_MS}).`,
          ),
        },
      },
      async (args, extra) => handle("bash", args, extra),
    );
  }
  return server;
}
