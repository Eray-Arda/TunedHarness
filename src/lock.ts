import {
  closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { HarnessError } from "./errors.js";

const GIVE_UP_MS = 90_000;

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

/**
 * Try once to take the lock. The lock file holds the owner pid and appears atomically (written to a
 * private temp file, then hard-linked into place, which fails with EEXIST if taken). A lock is stale
 * ONLY when its owner pid is dead; age is never a criterion.
 */
export function tryAcquireLock(file: string): boolean {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx");
  try {
    writeSync(fd, String(process.pid));
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  } finally {
    try { unlinkSync(tmp); } catch { /* ignore */ }
  }

  const owner = readOwner(file);
  if (owner === undefined || pidAlive(owner)) return false;
  // Dead owner: take over by renaming the lock to a unique name, then verify it is the one we inspected.
  const grave = `${file}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    renameSync(file, grave);
  } catch {
    return false; // someone else took it over first
  }
  const moved = readOwner(grave);
  if (moved !== owner) {
    // We raced a new owner and grabbed its fresh lock instead; put it back (link fails if retaken).
    try { linkSync(grave, file); } catch { /* retaken by someone else */ }
  }
  try { unlinkSync(grave); } catch { /* ignore */ }
  return false; // next loop iteration creates the lock via the atomic link path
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
  const owner = readOwner(file);
  if (owner === undefined || pidAlive(owner)) return false;
  // Take over by renaming, then verify we moved the dead lock and not a fresh one that won a race.
  const grave = `${file}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    renameSync(file, grave);
  } catch {
    return false;
  }
  const moved = readOwner(grave);
  if (moved !== owner) {
    try { linkSync(grave, file); } catch { /* retaken by someone else */ }
    try { unlinkSync(grave); } catch { /* ignore */ }
    return false;
  }
  try { unlinkSync(grave); } catch { /* ignore */ }
  return true;
}

/** Release a lock held by this process (no-op when it is not ours). */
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
  const cell = new Int32Array(new SharedArrayBuffer(4));
  while (!tryAcquireLock(file)) {
    if (Date.now() - start > GIVE_UP_MS) throw new HarnessError("LOCK_TIMEOUT", `Timed out waiting for lock ${file}`);
    Atomics.wait(cell, 0, 0, 10);
  }
  try {
    return fn();
  } finally {
    releaseLock(file);
  }
}
