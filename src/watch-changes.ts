import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isJobWorktreePath, worktreeGit } from "./git.js";
import type { Job } from "./jobs.js";

export interface Changes { files: number; added: number; removed: number; first?: string }

const DEFAULT_TTL_MS = 2000;
const GIT_TIMEOUT_MS = 2000;
const MAX_UNTRACKED_BYTES = 1024 * 1024;

function git(worktree: string, args: string[]): string {
  // A job's helper may be writing its git metadata right now: go through the checked entry point.
  if (isJobWorktreePath(worktree)) {
    return worktreeGit(worktree, args, {
      timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
  }
  return execFileSync("git", args, {
    cwd: worktree,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
}

interface NumstatRow { path: string; added: number; removed: number }

function parseCount(s: string): number {
  if (s === "-") return 0;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function trackedChanges(worktree: string, base: string): NumstatRow[] {
  const out = git(worktree, ["diff", "--numstat", "--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", base, "--"]);
  const rows: NumstatRow[] = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const path = parts.slice(2).join("\t");
    if (!path) continue;
    rows.push({ path, added: parseCount(parts[0]), removed: parseCount(parts[1]) });
  }
  return rows;
}

function untrackedPaths(worktree: string): string[] {
  const out = git(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return out.split("\0").filter((p) => p.length > 0);
}

function countLines(buf: Buffer): number {
  if (buf.length === 0) return 0;
  let lines = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) lines += 1;
  }
  if (buf[buf.length - 1] !== 0x0a) lines += 1;
  return lines;
}

export function readChanges(job: Job): Changes | undefined {
  try {
    const base = job.ownBase ?? job.baseRef;
    if (!job.worktree || !base) return undefined;
    const rows = trackedChanges(job.worktree, base);
    let files = 0;
    let added = 0;
    let removed = 0;
    let first: string | undefined;
    for (const row of rows) {
      files += 1;
      added += row.added;
      removed += row.removed;
      if (first === undefined) first = row.path;
    }
    for (const rel of untrackedPaths(job.worktree)) {
      const st = lstatSync(join(job.worktree, rel));
      if (!st.isFile() || st.size > MAX_UNTRACKED_BYTES) continue;
      let lines = 0;
      if (st.size > 0) {
        const buf = readFileSync(join(job.worktree, rel));
        if (buf.length > MAX_UNTRACKED_BYTES) continue;
        lines = countLines(buf);
      }
      files += 1;
      added += lines;
      if (first === undefined) first = rel;
    }
    if (files === 0) return undefined;
    const changes: Changes = { files, added, removed };
    if (first !== undefined) changes.first = first;
    return changes;
  } catch {
    return undefined;
  }
}

export function changesLabel(c: Changes): string {
  if (!c || c.files <= 0) return "";
  const name = c.files === 1 ? c.first ?? "1 file" : `${c.files} files`;
  const minus = c.removed > 0 ? ` −${c.removed}` : "";
  return `${name} +${c.added}${minus}`;
}

export function createChangesReader(o?: { ttlMs?: number }): (job: Job, now: number) => Changes | undefined {
  const ttlMs =
    typeof o?.ttlMs === "number" && Number.isFinite(o.ttlMs) && o.ttlMs >= 0 ? o.ttlMs : DEFAULT_TTL_MS;
  const cache = new Map<string, { state: Job["state"]; at: number; value: Changes | undefined }>();
  return (job: Job, now: number): Changes | undefined => {
    const cached = cache.get(job.id);
    if (cached && cached.state === job.state) {
      if (job.state !== "running" || (Number.isFinite(now) && now - cached.at < ttlMs)) {
        return cached.value;
      }
    }
    const value = readChanges(job);
    cache.set(job.id, { state: job.state, at: Number.isFinite(now) ? now : 0, value });
    return value;
  };
}
