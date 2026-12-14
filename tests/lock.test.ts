import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLock, withLockSync, tryAcquireLock } from "../src/lock.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
function lockFile(): string {
  const d = mkdtempSync(join(tmpdir(), "th-lock-"));
  dirs.push(d);
  return join(d, ".lock");
}
function deadPid(): number {
  return Number(execFileSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).trim());
}

describe("lock", () => {
  it("runs fn exclusively and releases", async () => {
    const f = lockFile();
    expect(await withLock(f, () => { expect(readFileSync(f, "utf8")).toBe(String(process.pid)); return 7; })).toBe(7);
    expect(existsSync(f)).toBe(false);
    expect(withLockSync(f, () => 8)).toBe(8);
  });

  it("takes over a lock owned by a dead pid immediately", async () => {
    const f = lockFile();
    writeFileSync(f, String(deadPid()));
    const t = Date.now();
    expect(await withLock(f, () => "ok")).toBe("ok");
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it("never breaks a lock owned by a live pid, however old", () => {
    const f = lockFile();
    writeFileSync(f, String(process.pid));
    const old = new Date(Date.now() - 3600_000);
    utimesSync(f, old, old);
    expect(tryAcquireLock(f)).toBe(false);
    expect(tryAcquireLock(f)).toBe(false);
    expect(readFileSync(f, "utf8")).toBe(String(process.pid));
  });
});
