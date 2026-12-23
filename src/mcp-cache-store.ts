import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync,
  type Dirent,
} from "node:fs";
import { dirname, join } from "node:path";
import { lockHeldByLiveProcess, removeStaleLock, withLockSync } from "./lock.js";

/** Fixed TTL for the stored server description (serverInfo, instructions, tools), in hours. */
export const DESCRIPTION_TTL_HOURS = 168;

function normaliseValue(value: unknown): unknown {
  if (typeof value === "string") return value.trim().replace(/\s+/g, " ");
  if (Array.isArray(value)) return value.map(normaliseValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = normaliseValue(v);
    return out;
  }
  return value;
}

/**
 * Normalise tool arguments: every string at any depth is trimmed with runs of whitespace collapsed to
 * one space; top-level string values whose key is in `ignoreCaseArgs` are also lowercased.
 */
export function normaliseArgs(
  args: Record<string, unknown>,
  ignoreCaseArgs: string[],
): Record<string, unknown> {
  const ignore = new Set(ignoreCaseArgs);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    let n = normaliseValue(v);
    if (ignore.has(k) && typeof n === "string") n = n.toLowerCase();
    out[k] = n;
  }
  return out;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src).sort()) out[k] = canonical(src[k]);
    return out;
  }
  return value;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

/** What identifies an upstream server in cache keys. */
export interface UpstreamIdentity {
  command: string;
  args: string[];
  /** Fingerprint of the server's declared env values (see `envFingerprint`), so accounts never share answers. */
  envFingerprint?: string;
  /** Main repo root, set only for project-local servers (run from a file inside the repo). */
  repoScope?: string;
}

/** Hash of the declared env values; undefined when the server declares none. Never persist or log it. */
export function envFingerprint(names: string[] | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (!names || names.length === 0) return undefined;
  return sha256(Object.fromEntries(names.map((name) => [name, env[name] ?? null])));
}

function identity({ command, args, envFingerprint, repoScope }: UpstreamIdentity): UpstreamIdentity {
  // Undefined fields are dropped by JSON.stringify, so unscoped keys do not change.
  return { command, args, envFingerprint, repoScope };
}

/** Cache key for a tool result: upstream identity (not the config server name), tool, args. */
export function resultKey(
  upstream: UpstreamIdentity,
  tool: string,
  normalisedArgs: Record<string, unknown>,
): string {
  return sha256({
    kind: "result",
    upstream: identity(upstream),
    tool,
    args: normalisedArgs,
  });
}

/** Cache key for the stored server description (distinct namespace from result keys). */
export function descriptionKey(upstream: UpstreamIdentity): string {
  return sha256({
    kind: "description",
    upstream: identity(upstream),
  });
}

export interface ResultEntry {
  kind: "result";
  server: string;
  tool: string;
  args: Record<string, unknown>;
  storedAt: number;
  expiresAt: number;
  result: unknown;
}

export interface DescriptionEntry {
  kind: "description";
  server: string;
  storedAt: number;
  expiresAt: number;
  serverInfo: { name: string; version: string };
  instructions?: string;
  tools: unknown[];
}

export function entryPath(cacheDir: string, key: string): string {
  return join(cacheDir, key.slice(0, 2), `${key}.json`);
}

export function lockPath(cacheDir: string, key: string): string {
  return join(cacheDir, key.slice(0, 2), `${key}.lock`);
}

/** Create `dir` (inside `cacheDir`) readable by the current user only, tightening older directories. */
export function ensureCacheDir(cacheDir: string, dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(cacheDir, 0o700);
  chmodSync(dir, 0o700);
}

/** Read a fresh cached entry; undefined when missing, unparseable or `now >= expiresAt`. */
export function readFresh<T extends { expiresAt: number }>(
  cacheDir: string,
  key: string,
  now = Date.now(),
): T | undefined {
  try {
    const parsed = JSON.parse(readFileSync(entryPath(cacheDir, key), "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return undefined;
    if (typeof (parsed as { expiresAt?: unknown }).expiresAt !== "number") return undefined;
    const entry = parsed as T;
    return now >= entry.expiresAt ? undefined : entry;
  } catch {
    return undefined;
  }
}

/** Write an entry atomically (temp file in the shard dir, then rename). */
export function writeEntry(cacheDir: string, key: string, entry: ResultEntry | DescriptionEntry): void {
  const file = entryPath(cacheDir, key);
  ensureCacheDir(cacheDir, dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function readCounts(file: string): { hits: number; misses: number } {
  let hits = 0;
  let misses = 0;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { hits?: unknown; misses?: unknown } | null;
    if (typeof parsed?.hits === "number" && Number.isFinite(parsed.hits)) hits = parsed.hits;
    if (typeof parsed?.misses === "number" && Number.isFinite(parsed.misses)) misses = parsed.misses;
  } catch { /* missing or corrupt: start from zero */ }
  return { hits, misses };
}

/** Increment today's (UTC) hit or miss counter under a lock. */
export function recordStat(cacheDir: string, kind: "hit" | "miss", now = Date.now()): void {
  const dir = join(cacheDir, "stats");
  const file = join(dir, `${utcDate(now)}.json`);
  ensureCacheDir(cacheDir, dir);
  withLockSync(`${file}.lock`, () => {
    const counts = readCounts(file);
    if (kind === "hit") counts.hits++;
    else counts.misses++;
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ hits: counts.hits, misses: counts.misses }), { mode: 0o600 });
      renameSync(tmp, file);
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    }
  });
}

/** Per-day stats for the last `days` UTC days, newest first; days without a file are omitted. */
export function readStats(
  cacheDir: string,
  days = 30,
  now = Date.now(),
): { date: string; hits: number; misses: number }[] {
  if (days <= 0) return [];
  const statsDir = join(cacheDir, "stats");
  let files: string[];
  try {
    files = readdirSync(statsDir);
  } catch {
    return [];
  }
  const today = utcDate(now);
  const cutoff = utcDate(now - (days - 1) * 86_400_000);
  const out: { date: string; hits: number; misses: number }[] = [];
  for (const name of files) {
    const match = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(name);
    if (!match) continue;
    const date = match[1];
    if (date < cutoff || date > today) continue;
    const file = join(statsDir, name);
    try {
      JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    out.push({ date, ...readCounts(file) });
  }
  out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return out;
}

/** Count cache entry files and their total size; lock files and stats are excluded. */
export function cacheSummary(cacheDir: string): { entries: number; bytes: number } {
  let entries = 0;
  let bytes = 0;
  let shards: Dirent[];
  try {
    shards = readdirSync(cacheDir, { withFileTypes: true });
  } catch {
    return { entries, bytes };
  }
  for (const shard of shards) {
    if (!shard.isDirectory() || shard.name === "stats") continue;
    const shardDir = join(cacheDir, shard.name);
    let files: string[];
    try {
      files = readdirSync(shardDir);
    } catch {
      continue;
    }
    for (const name of files) {
      if (!name.endsWith(".json")) continue;
      try {
        const st = statSync(join(shardDir, name));
        if (st.isFile()) {
          entries++;
          bytes += st.size;
        }
      } catch { /* vanished */ }
    }
  }
  return { entries, bytes };
}

function entryExpiredOrInvalid(file: string, now: number): boolean {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return true;
    const expiresAt = (parsed as { expiresAt?: unknown }).expiresAt;
    return typeof expiresAt !== "number" || now >= expiresAt;
  } catch {
    return true;
  }
}

/**
 * Remove entry files (all, or only expired/unparseable ones) and stale locks. Entries guarded by a
 * live process's lock are kept and counted in `skippedLocked`. The `stats/` directory is never touched.
 */
export function clearCache(
  cacheDir: string,
  opts: { expiredOnly: boolean; now?: number },
): { removed: number; skippedLocked: number } {
  const now = opts.now ?? Date.now();
  let removed = 0;
  let skippedLocked = 0;
  let shards: Dirent[];
  try {
    shards = readdirSync(cacheDir, { withFileTypes: true });
  } catch {
    return { removed, skippedLocked };
  }
  for (const shard of shards) {
    if (!shard.isDirectory() || shard.name === "stats") continue;
    const shardDir = join(cacheDir, shard.name);
    let files: string[];
    try {
      files = readdirSync(shardDir);
    } catch {
      continue;
    }
    for (const name of files) {
      if (!name.endsWith(".json")) continue;
      const file = join(shardDir, name);
      if (opts.expiredOnly && !entryExpiredOrInvalid(file, now)) continue;
      const lock = join(shardDir, `${name.slice(0, -".json".length)}.lock`);
      if (lockHeldByLiveProcess(lock)) {
        skippedLocked++;
        continue;
      }
      try {
        unlinkSync(file);
        removed++;
      } catch { /* already gone */ }
    }
    for (const name of files) {
      if (!name.endsWith(".lock")) continue;
      const lock = join(shardDir, name);
      if (lockHeldByLiveProcess(lock)) continue;
      removeStaleLock(lock);
    }
  }
  return { removed, skippedLocked };
}
