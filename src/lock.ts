import { closeSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";

const STALE_MS = 60_000;
const GIVE_UP_MS = 90_000;

function tryAcquire(file: string): boolean {
  try {
    closeSync(openSync(file, "wx"));
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    try {
      if (Date.now() - statSync(file).mtimeMs > STALE_MS) unlinkSync(file);
    } catch { /* raced with the holder releasing */ }
    return false;
  }
}

function release(file: string): void {
  try { unlinkSync(file); } catch { /* already gone */ }
}

/** Exclusive-create lockfile; a lock older than 60 s is considered stale and broken. */
export async function withLock<T>(file: string, fn: () => T | Promise<T>): Promise<T> {
  mkdirSync(dirname(file), { recursive: true });
  const start = Date.now();
  while (!tryAcquire(file)) {
    if (Date.now() - start > GIVE_UP_MS) throw new Error(`Timed out waiting for lock ${file}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  try {
    return await fn();
  } finally {
    release(file);
  }
}

/** Synchronous variant (busy-waits via Atomics.wait) for code paths that cannot be async. */
export function withLockSync<T>(file: string, fn: () => T): T {
  mkdirSync(dirname(file), { recursive: true });
  const start = Date.now();
  const cell = new Int32Array(new SharedArrayBuffer(4));
  while (!tryAcquire(file)) {
    if (Date.now() - start > GIVE_UP_MS) throw new Error(`Timed out waiting for lock ${file}`);
    Atomics.wait(cell, 0, 0, 25);
  }
  try {
    return fn();
  } finally {
    release(file);
  }
}
