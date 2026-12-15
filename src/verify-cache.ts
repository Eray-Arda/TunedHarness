import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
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

/** Cache key: sha256 of the verify command string and the git tree sha. */
export function verifyCacheKey(command: string, treeSha: string): string {
  return createHash("sha256").update(command).update("\0").update(treeSha).digest("hex");
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Resolve the cache context for `cwd` and `command`, or undefined when caching must not be used:
 * not a git worktree, detached from a HEAD tree, or any uncommitted change (untracked included,
 * gitignored files excluded by `git status --porcelain`). Never throws.
 */
export function resolveVerifyCacheContext(cwd: string, command: string): VerifyCacheContext | undefined {
  try {
    if (cwd.trim() === "") return undefined;
    if (git(cwd, ["status", "--porcelain"]).trim() !== "") return undefined;
    const treeSha = git(cwd, ["rev-parse", "HEAD^{tree}"]).trim();
    if (!/^[0-9a-f]{40,64}$/.test(treeSha)) return undefined;
    const common = git(cwd, ["rev-parse", "--git-common-dir"]).trim();
    if (!common) return undefined;
    const commonDir = isAbsolute(common) ? common : resolve(cwd, common);
    const repoRoot = dirname(commonDir);
    const key = verifyCacheKey(command, treeSha);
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
