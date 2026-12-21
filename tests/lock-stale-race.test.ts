import { afterEach, describe, expect, it } from "vitest";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { releaseLock, removeStaleLock, tryAcquireLock } from "../src/lock.js";

const ROOT = resolve(import.meta.dirname, "..");
const LOCK_MODULE = pathToFileURL(join(ROOT, "dist", "lock.js")).href;
const dirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  while (children.length) {
    const c = children.pop()!;
    try { c.kill("SIGKILL"); } catch { /* already gone */ }
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "th-lock-race-"));
  dirs.push(d);
  return d;
}

function deadPid(): number {
  return Number(execFileSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).trim());
}

const WORKER_SOURCE = `
import { existsSync, mkdirSync, rmdirSync, appendFileSync, writeFileSync } from "node:fs";
import { tryAcquireLock, withLock } from ${JSON.stringify(LOCK_MODULE)};
const [mode, lockPath, workDir, logPath, id, iterationsRaw, startPath] = process.argv.slice(1);
const cell = new Int32Array(new SharedArrayBuffer(4));
if (mode === "crash") {
  const ok = tryAcquireLock(lockPath);
  writeFileSync(logPath, ok ? "ok" : "failed");
  if (!ok) process.exit(3);
  for (;;) Atomics.wait(cell, 0, 0, 1000);
}
const iterations = Number(iterationsRaw);
while (!existsSync(startPath)) Atomics.wait(cell, 0, 0, 2);
for (let i = 0; i < iterations; i++) {
  await withLock(lockPath, () => {
    let inside = false;
    try {
      mkdirSync(workDir);
      inside = true;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    if (!inside) {
      appendFileSync(logPath, "VIOLATION " + id + ":" + i + "\\n");
      return;
    }
    appendFileSync(logPath, id + ":" + i + "\\n");
    Atomics.wait(cell, 0, 0, 2);
    try { rmdirSync(workDir); } catch { /* ignore */ }
  }, 15000);
}
`;

async function waitFor(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("stale lock recovery and mutual exclusion", () => {
  it("cleans a dead guard and takes over its stale lock", () => {
    const f = join(tempDir(), ".lock");
    const dead = deadPid();
    writeFileSync(f, String(dead));
    const guard = `${f}.guard`;
    mkdirSync(guard);
    writeFileSync(join(guard, `${dead}-0123456789abcdef`), String(dead));

    // The stale lock is removed but this call reports false; the retry acquires it.
    expect(tryAcquireLock(f)).toBe(false);
    expect(existsSync(f)).toBe(false);
    expect(existsSync(guard)).toBe(false);

    expect(tryAcquireLock(f)).toBe(true);
    expect(readFileSync(f, "utf8")).toBe(String(process.pid));
    releaseLock(f);
    expect(existsSync(f)).toBe(false);
    expect(existsSync(guard)).toBe(false);
  });

  it("cleans crash-left private guard temp directories", () => {
    const f = join(tempDir(), ".lock");
    const dead = deadPid();
    const marker = `${dead}-0123456789abcdef`;
    const deadTemp = `${f}.guard.${marker}`;
    mkdirSync(deadTemp);
    writeFileSync(join(deadTemp, marker), String(dead));

    expect(tryAcquireLock(f)).toBe(true);
    expect(existsSync(f)).toBe(true);
    expect(existsSync(deadTemp)).toBe(false);
    releaseLock(f);
    expect(existsSync(f)).toBe(false);
  });

  it("never removes a stale-looking lock while a live process holds the guard", () => {
    const f = join(tempDir(), ".lock");
    const dead = deadPid();
    writeFileSync(f, String(dead));
    const guard = `${f}.guard`;
    mkdirSync(guard);
    writeFileSync(join(guard, `${process.pid}-0123456789abcdef`), String(process.pid));

    expect(removeStaleLock(f)).toBe(false);
    expect(tryAcquireLock(f)).toBe(false);
    expect(readFileSync(f, "utf8")).toBe(String(dead));
    expect(existsSync(guard)).toBe(true);
  });

  it("removeStaleLock removes a dead owner's lock exactly once and never a live owner's", () => {
    const f = join(tempDir(), ".lock");
    writeFileSync(f, String(process.pid));
    expect(removeStaleLock(f)).toBe(false);
    expect(existsSync(f)).toBe(true);

    writeFileSync(f, String(deadPid()));
    expect(removeStaleLock(f)).toBe(true);
    expect(existsSync(f)).toBe(false);
    expect(removeStaleLock(f)).toBe(false);
  });

  it("multi-process stress recovers a crashed owner's stale lock with no overlapping critical sections", async () => {
    const dir = tempDir();
    const lockPath = join(dir, ".lock");
    const startPath = join(dir, "start");
    const activeDir = join(dir, "active");
    const ready = join(dir, "crash-ready");

    // A real process acquires the lock and is killed, leaving its dead pid behind.
    const crasher = spawn(process.execPath, [
      "--input-type=module", "-e", WORKER_SOURCE,
      "crash", lockPath, activeDir, ready, "crash", "0", startPath,
    ], { stdio: ["ignore", "ignore", "pipe"] });
    children.push(crasher);
    await waitFor(() => existsSync(ready));
    expect(readFileSync(ready, "utf8")).toBe("ok");
    const crasherExited = new Promise<void>((resolveExit) => crasher.once("close", () => resolveExit()));
    crasher.kill("SIGKILL");
    await crasherExited;
    expect(readFileSync(lockPath, "utf8")).toBe(String(crasher.pid));

    // Also leave a stale sidecar guard and a crash-left private temp directory for that dead owner.
    const staleGuard = `${lockPath}.guard`;
    mkdirSync(staleGuard);
    writeFileSync(join(staleGuard, `${crasher.pid}-deadbeef`), String(crasher.pid));
    const staleTemp = `${lockPath}.guard.${crasher.pid}-abcdef`;
    mkdirSync(staleTemp);
    writeFileSync(join(staleTemp, `${crasher.pid}-abcdef`), String(crasher.pid));

    const workers = 8;
    const iterations = 6;
    const logs = Array.from({ length: workers }, (_, i) => join(dir, `w-${i}.log`));
    const exits: Promise<number | null>[] = [];
    const errors: string[] = [];
    for (let i = 0; i < workers; i++) {
      const child = spawn(process.execPath, [
        "--input-type=module", "-e", WORKER_SOURCE,
        "worker", lockPath, activeDir, logs[i], `w${i}`, String(iterations), startPath,
      ], { stdio: ["ignore", "ignore", "pipe"] });
      children.push(child);
      child.stderr.on("data", (chunk) => errors.push(String(chunk)));
      exits.push(new Promise<number | null>((resolveExit) => child.once("close", (code) => resolveExit(code))));
    }

    writeFileSync(startPath, "");
    const codes = await Promise.all(exits);
    expect(codes).toEqual(Array(workers).fill(0));
    expect(errors.join("")).toBe("");
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(staleGuard)).toBe(false);
    expect(existsSync(staleTemp)).toBe(false);
    expect(readdirSync(dir).filter((name) => name.includes(".guard"))).toEqual([]);

    const seen = new Set<string>();
    let violations = 0;
    for (const log of logs) {
      for (const line of readFileSync(log, "utf8").trim().split("\n").filter(Boolean)) {
        if (line.startsWith("VIOLATION")) { violations++; continue; }
        seen.add(line);
      }
    }
    expect(violations).toBe(0);
    const expected = Array.from({ length: workers }, (_, i) =>
      Array.from({ length: iterations }, (__, j) => `w${i}:${j}`)).flat();
    expect(seen.size).toBe(expected.length);
    for (const entry of expected) expect(seen.has(entry)).toBe(true);
  }, 30000);
});
