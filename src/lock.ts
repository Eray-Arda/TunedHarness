import {
  closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync,
  rmdirSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { HarnessError } from "./errors.js";

const GIVE_UP_MS = 90_000;
const GUARD_RETRY_ATTEMPTS = 32;
const WAIT_CELL = new Int32Array(new SharedArrayBuffer(4));
const GUARD_MARKER_RE = /^(\d+)-[0-9a-f]+$/;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readOwner(file: string): number | undefined {
  try {
    const n = Number(readFileSync(file, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

interface LockGuard {
  dir: string;
  markerPath: string;
  tmpRoot: string;
}

function guardDirFor(file: string): string {
  return `${file}.guard`;
}

function guardTmpRootFor(file: string): string {
  return `${file}.guard.tmp`;
}

/**
 * Inspect a contended guard directory. Markers are uniquely named `<pid>-<nonce>`, so stale cleanup
 * can unlink exactly the marker it inspected and can never remove a fresh owner's marker (the fresh
 * directory has a different marker name). `rmdir` only removes an empty directory, so a fresh
 * nonempty guard is never removed either.
 */
function clearStaleGuard(dir: string): "held" | "retry" {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "retry" : "held";
  }
  let held = false;
  for (const name of names) {
    const match = GUARD_MARKER_RE.exec(name);
    if (!match) { held = true; continue; }
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0) { held = true; continue; }
    if (pidAlive(pid)) { held = true; continue; }
    try { unlinkSync(join(dir, name)); } catch { /* already gone or replaced */ }
  }
  if (held) return "held";
  // Only removes the directory when empty; a fresh owner that atomically replaced the emptied
  // directory with a populated one makes this fail harmlessly.
  try { rmdirSync(dir); } catch { /* not empty (fresh owner) or already gone */ }
  return "retry";
}

/**
 * Remove private temp directories left behind by crashed guard acquirers. Each temp directory is
 * uniquely named `<pid>-<nonce>` and contains a marker with the same name, so cleanup only unlinks
 * exact observed dead-owner names and only removes the directory when empty; a fresh temp directory
 * (live pid) or a directory atomically repopulated by a fresh owner is never deleted.
 */
function clearStaleGuardTemps(tmpRoot: string): void {
  let names: string[];
  try {
    names = readdirSync(tmpRoot);
  } catch {
    return;
  }
  for (const name of names) {
    const match = GUARD_MARKER_RE.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pidAlive(pid)) continue;
    const tempDir = join(tmpRoot, name);
    let inner: string[];
    try {
      inner = readdirSync(tempDir);
    } catch {
      continue;
    }
    for (const entry of inner) {
      if (entry === name) {
        try { unlinkSync(join(tempDir, entry)); } catch { /* already gone */ }
      }
    }
    try { rmdirSync(tempDir); } catch { /* not empty or already gone */ }
  }
}

/**
 * Try once to acquire the sidecar guard for a lock file. The guard is a nonempty directory holding a
 * uniquely named owner marker. It is published by atomically renaming a private, pre-populated temp
 * directory into place. POSIX rename cannot replace a nonempty directory, so two acquirers can never
 * both hold it, and a freshly published guard can never be deleted by a delayed stale remover.
 */
function tryAcquireGuard(file: string): LockGuard | undefined {
  const dir = guardDirFor(file);
  const tmpRoot = guardTmpRootFor(file);
  for (let attempt = 0; attempt < GUARD_RETRY_ATTEMPTS; attempt++) {
    try {
      mkdirSync(tmpRoot);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    clearStaleGuardTemps(tmpRoot);
    const marker = `${process.pid}-${randomBytes(8).toString("hex")}`;
    const tmp = join(tmpRoot, marker);
    let moved = false;
    try {
      try {
        mkdirSync(tmp);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "ENOENT") continue; // tmpRoot was removed by a concurrent rmdir
        if (code === "EEXIST") continue; // astronomically unlikely nonce collision
        throw e;
      }
      writeFileSync(join(tmp, marker), String(process.pid));
      try {
        renameSync(tmp, dir);
        moved = true;
        try { rmdirSync(tmpRoot); } catch { /* another acquirer's temp or already gone */ }
        return { dir, markerPath: join(dir, marker), tmpRoot };
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "ENOTDIR" && code !== "EISDIR" && code !== "ENOENT") {
          throw e;
        }
      }
    } finally {
      if (!moved) {
        try { unlinkSync(join(tmp, marker)); } catch { /* ignore */ }
        try { rmdirSync(tmp); } catch { /* ignore */ }
        try { rmdirSync(tmpRoot); } catch { /* ignore */ }
      }
    }
    const status = clearStaleGuard(dir);
    if (status === "held") return undefined;
  }
  return undefined;
}

function releaseGuard(guard: LockGuard): void {
  // Unlink our exact unique marker first. If a fresh owner atomically replaces the emptied guard
  // directory before the rmdir below, rmdir fails (nonempty) and the fresh guard is untouched.
  try { unlinkSync(guard.markerPath); } catch { /* already gone */ }
  try { rmdirSync(guard.dir); } catch { /* already gone or replaced by a fresh guard */ }
  try { rmdirSync(guard.tmpRoot); } catch { /* not empty (other acquirers) or already gone */ }
}

/** Create the pid-bearing lock file only when absent; never replaces an existing file. */
function createLockFile(file: string): boolean {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  let created = false;
  try {
    const fd = openSync(tmp, "wx");
    created = true;
    try {
      writeSync(fd, String(process.pid));
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, file);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
  } finally {
    if (created) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
}

/**
 * Try once to take the lock. The lock file holds the owner pid and appears atomically (written to a
 * private temp file, then hard-linked into place, which fails with EEXIST if taken). A lock is stale
 * ONLY when its owner pid is dead; age is never a criterion. Creation and stale cleanup are
 * serialized by the sidecar guard above, so a delayed contender can never rename/remove a newer
 * live owner's lock; release only unlinks this process's own live-pid lock.
 */
export function tryAcquireLock(file: string): boolean {
  const initial = readOwner(file);
  if (initial !== undefined) {
    if (pidAlive(initial)) return false;
  } else if (existsSync(file)) {
    return false; // unreadable existing lock: never steal
  }

  const guard = tryAcquireGuard(file);
  if (!guard) return false;
  try {
    const owner = readOwner(file);
    if (owner !== undefined) {
      if (pidAlive(owner)) return false;
      // Dead owner: remove the stale lock and report false; the caller retries and acquires next.
      try { unlinkSync(file); } catch { /* gone or already replaced under the guard */ }
      return false;
    }
    if (existsSync(file)) return false;
    return createLockFile(file);
  } finally {
    releaseGuard(guard);
  }
}

/** Pid recorded in a lock file, or undefined when unreadable/not a positive integer. */
export function lockOwner(file: string): number | undefined {
  return readOwner(file);
}

/** True when the lock file exists and its owner pid is alive (dead or unreadable is not live). */
export function lockHeldByLiveProcess(file: string): boolean {
  const owner = readOwner(file);
  return owner !== undefined && pidAlive(owner);
}

/**
 * Remove a lock file whose owner pid is dead. Never removes a lock owned by a live process and never
 * treats age as staleness; returns true only when this call removed a dead owner's lock.
 */
export function removeStaleLock(file: string): boolean {
  const initial = readOwner(file);
  if (initial === undefined || pidAlive(initial)) return false;
  let guard: LockGuard | undefined;
  try { guard = tryAcquireGuard(file); } catch { return false; }
  if (!guard) return false;
  try {
    const owner = readOwner(file);
    if (owner === undefined || pidAlive(owner)) return false;
    try { unlinkSync(file); } catch { return false; }
    return true;
  } finally {
    releaseGuard(guard);
  }
}

/**
 * Release a lock held by this process (no-op when it is not ours). No guard is needed: only a live
 * owner releases its own pid, stale cleanup never unlinks a live owner's lock, and acquisition uses
 * an exclusive hard link, so nothing can replace the lock file between this owner check and unlink.
 */
export function releaseLock(file: string): void {
  if (readOwner(file) !== process.pid) return;
  try { unlinkSync(file); } catch { /* already gone */ }
}

/** Exclusive lockfile keyed to the owner pid; only a dead owner's lock is taken over. */
export async function withLock<T>(file: string, fn: () => T | Promise<T>, giveUpMs = GIVE_UP_MS): Promise<T> {
  mkdirSync(dirname(file), { recursive: true });
  const start = Date.now();
  while (!tryAcquireLock(file)) {
    if (Date.now() - start > giveUpMs) throw new HarnessError("LOCK_TIMEOUT", `Timed out waiting for lock ${file}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  try {
    return await fn();
  } finally {
    releaseLock(file);
  }
}

/**
 * Non-blocking synchronous variant: makes a single tryAcquireLock attempt, and either runs `fn` and
 * releases the lock, or returns { ran: false } immediately without waiting.
 */
export function tryWithLockSync<T>(file: string, fn: () => T): { ran: true; value: T } | { ran: false } {
  mkdirSync(dirname(file), { recursive: true });
  if (!tryAcquireLock(file)) return { ran: false };
  try {
    return { ran: true, value: fn() };
  } finally {
    releaseLock(file);
  }
}

/** Synchronous variant (busy-waits via Atomics.wait) for code paths that cannot be async. */
export function withLockSync<T>(file: string, fn: () => T): T {
  mkdirSync(dirname(file), { recursive: true });
  const start = Date.now();
  while (!tryAcquireLock(file)) {
    if (Date.now() - start > GIVE_UP_MS) throw new HarnessError("LOCK_TIMEOUT", `Timed out waiting for lock ${file}`);
    Atomics.wait(WAIT_CELL, 0, 0, 10);
  }
  try {
    return fn();
  } finally {
    releaseLock(file);
  }
}
