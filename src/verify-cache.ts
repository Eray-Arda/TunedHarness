import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isJobWorktreePath, worktreeGit } from "./git.js";
import { harnessHome } from "./paths.js";
import { repoKey } from "./state.js";
import type { VerificationRecord } from "./verify.js";

/** Maximum number of cached verify results kept per repo; oldest entries are pruned on write. */
export const MAX_VERIFY_CACHE_ENTRIES = 200;

export interface VerifyCacheContext {
  repoRoot: string;
  treeSha: string;
  command: string;
  key: string;
  file: string;
}

/** Directory holding one repo's verify cache, outside the repo tree under the harness home. */
export function verifyCacheDir(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(harnessHome(env), "verify-cache", repoKey(repoRoot));
}

/**
 * Cache key: sha256 of the verify command string, the git tree sha and an optional fingerprint of the
 * configured `worktree.link` paths. An empty fingerprint produces the legacy key.
 */
export function verifyCacheKey(command: string, treeSha: string, linkFingerprint = ""): string {
  const hash = createHash("sha256").update(command).update("\0").update(treeSha);
  if (linkFingerprint !== "") hash.update("\0").update(linkFingerprint);
  return hash.digest("hex");
}

function isMissingError(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Short fingerprint of the configured `worktree.link` paths relative to the main repo root: for each path,
 * the mtimeMs+size of `<P>/.package-lock.json` when present, else the lstat mtimeMs (or "missing"), plus the
 * realpath when P is a symlink. Empty for no paths; "unavailable" on any fs error. Never throws.
 */
export function verifyLinkFingerprint(repoRoot: string, linkPaths: string[]): string {
  if (linkPaths.length === 0) return "";
  try {
    const parts: string[] = [];
    for (const rel of linkPaths) {
      const path = join(repoRoot, rel);
      let entry: string;
      let lockStat: ReturnType<typeof statSync> | undefined = undefined;
      try {
        lockStat = statSync(join(path, ".package-lock.json"));
      } catch (e) {
        if (!isMissingError(e)) return "unavailable";
      }
      if (lockStat) {
        entry = `${rel}:lock:${lockStat.mtimeMs}:${lockStat.size}`;
      } else {
        try {
          entry = `${rel}:lstat:${lstatSync(path).mtimeMs}`;
        } catch (e) {
          if (!isMissingError(e)) return "unavailable";
          entry = `${rel}:missing`;
        }
      }
      try {
        if (lstatSync(path).isSymbolicLink()) entry += `:link:${realpathSync(path)}`;
      } catch (e) {
        if (!isMissingError(e)) return "unavailable";
      }
      parts.push(entry);
    }
    return parts.join("|");
  } catch {
    return "unavailable";
  }
}

function git(cwd: string, args: string[]): string {
  // A helper wrote to a job worktree: only the checked entry point may run git there.
  if (isJobWorktreePath(cwd)) return worktreeGit(cwd, args);
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * The HEAD commit of a worktree without uncommitted changes (gitignored files aside); otherwise undefined.
 * Also undefined with any submodule entry: `git status` would enter it and follow the settings of a
 * repository that a sandboxed command may have planted there. Never throws.
 */
export function cleanHead(cwd: string): string | undefined {
  try {
    if (/(^|\0)160000 /.test(git(cwd, ["ls-files", "-s", "-z"]))) return undefined;
    if (git(cwd, ["status", "--porcelain"]).trim() !== "") return undefined;
    return git(cwd, ["rev-parse", "HEAD"]).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the cache context for `cwd` and `command`, or undefined when caching must not be used:
 * not a git worktree, detached from a HEAD tree, or any uncommitted change (untracked included,
 * gitignored files excluded by `git status --porcelain`). Never throws.
 */
export function resolveVerifyCacheContext(
  cwd: string,
  command: string,
  linkPaths: string[] = [],
): VerifyCacheContext | undefined {
  try {
    if (cwd.trim() === "") return undefined;
    if (git(cwd, ["status", "--porcelain"]).trim() !== "") return undefined;
    const treeSha = git(cwd, ["rev-parse", "HEAD^{tree}"]).trim();
    if (!/^[0-9a-f]{40,64}$/.test(treeSha)) return undefined;
    const common = git(cwd, ["rev-parse", "--git-common-dir"]).trim();
    if (!common) return undefined;
    const commonDir = isAbsolute(common) ? common : resolve(cwd, common);
    const repoRoot = dirname(commonDir);
    const key = verifyCacheKey(command, treeSha, verifyLinkFingerprint(repoRoot, linkPaths));
    const file = join(verifyCacheDir(repoRoot), `${key}.json`);
    return { repoRoot, treeSha, command, key, file };
  } catch {
    return undefined;
  }
}

function recordFromStored(data: unknown, command: string): VerificationRecord | undefined {
  if (!data || typeof data !== "object") return undefined;
  const d = data as Record<string, unknown>;
  if (d.ok !== true || d.command !== command) return undefined;
  const record: VerificationRecord = { command, ok: true };
  if (typeof d.exitCode === "number") record.exitCode = d.exitCode;
  if (typeof d.signal === "string") record.signal = d.signal;
  if (d.timedOut === true) record.timedOut = true;
  if (typeof d.durationMs === "number") record.durationMs = d.durationMs;
  if (typeof d.outputTail === "string") record.outputTail = d.outputTail;
  if (typeof d.originalDurationMs === "number") record.originalDurationMs = d.originalDurationMs;
  if (typeof d.originalWorktreePath === "string") record.originalWorktreePath = d.originalWorktreePath;
  return record;
}

/** Read a cached passing result. Missing, unreadable, corrupt or mismatched entries are misses. */
export function readVerifyCache(ctx: VerifyCacheContext): VerificationRecord | undefined {
  try {
    const raw = readFileSync(ctx.file, "utf8");
    return recordFromStored(JSON.parse(raw), ctx.command);
  } catch {
    return undefined;
  }
}

function pruneVerifyCache(dir: string): void {
  try {
    const names = readdirSync(dir).filter((n) => n.endsWith(".json"));
    if (names.length <= MAX_VERIFY_CACHE_ENTRIES) return;
    const entries: { name: string; mtime: number }[] = [];
    for (const name of names) {
      try {
        entries.push({ name, mtime: statSync(join(dir, name)).mtimeMs });
      } catch { /* vanished or unreadable: ignore */ }
    }
    entries.sort((a, b) => b.mtime - a.mtime);
    for (const old of entries.slice(MAX_VERIFY_CACHE_ENTRIES)) {
      try { rmSync(join(dir, old.name), { force: true }); } catch { /* best effort */ }
    }
  } catch { /* pruning is best effort */ }
}

/** Atomically store a passing result (temp file + rename) and prune the cache to its newest entries. */
export function writeVerifyCache(ctx: VerifyCacheContext, record: VerificationRecord): void {
  if (!record.ok) return;
  const { cached: _cached, ...rest } = record;
  const entry = { ...rest, command: ctx.command, ok: true };
  const dir = dirname(ctx.file);
  mkdirSync(dir, { recursive: true });
  const tmp = `${ctx.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(entry) + "\n");
    renameSync(tmp, ctx.file);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
  pruneVerifyCache(dir);
}
