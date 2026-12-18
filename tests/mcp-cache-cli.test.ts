import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { entryPath, lockPath, recordStat, resultKey, writeEntry, type ResultEntry } from "../src/mcp-cache-store.js";

const ROOT = resolve(import.meta.dirname, "..");
const upstream = { command: "npx", args: ["-y", "@brave/brave-search-mcp-server@2.2.0"] };

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "th-cache-cli-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function run(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync("node", [join(ROOT, "dist", "cli.js"), ...args], {
    encoding: "utf8",
    env: { ...process.env, HARNESS_HOME: home, HARNESS_SKIP_MODEL_PROBE: "1" },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function entry(expiresAt: number): ResultEntry {
  return {
    kind: "result",
    server: "brave",
    tool: "brave_web_search",
    args: { query: "q" },
    storedAt: expiresAt - 1000,
    expiresAt,
    result: { content: [{ type: "text", text: "ok" }] },
  };
}

describe("harness cache", () => {
  it("stats with no cache", () => {
    const r = run("cache", "stats");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("No cache yet.");
  });

  it("stats shows today's counts and totals", () => {
    const dir = join(home, "mcp-cache");
    recordStat(dir, "hit");
    recordStat(dir, "hit");
    recordStat(dir, "miss");
    const now = Date.now();
    writeEntry(dir, resultKey(upstream, "brave_web_search", { query: "a" }), entry(now + 1_000_000));
    writeEntry(dir, resultKey(upstream, "brave_web_search", { query: "b" }), entry(now + 1_000_000));
    const r = run("cache", "stats");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(new Date().toISOString().slice(0, 10));
    expect(r.stdout).toContain("2 hits");
    expect(r.stdout).toContain("1 miss");
    expect(r.stdout).toContain("2 entries");
    expect(r.stdout).toMatch(/\d+(\.\d)? (B|KB|MB)/);
  });

  it("clear --expired removes only expired entries", () => {
    const dir = join(home, "mcp-cache");
    const now = Date.now();
    const freshKey = resultKey(upstream, "brave_web_search", { query: "fresh" });
    const expiredKey = resultKey(upstream, "brave_web_search", { query: "expired" });
    writeEntry(dir, freshKey, entry(now + 1_000_000));
    writeEntry(dir, expiredKey, entry(now - 1_000_000));
    const r = run("cache", "clear", "--expired");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Removed 1");
    expect(existsSync(entryPath(dir, freshKey))).toBe(true);
    expect(existsSync(entryPath(dir, expiredKey))).toBe(false);
  });

  it("clear removes all entries but keeps stats", () => {
    const dir = join(home, "mcp-cache");
    const now = Date.now();
    const freshKey = resultKey(upstream, "brave_web_search", { query: "a" });
    const expiredKey = resultKey(upstream, "brave_web_search", { query: "b" });
    writeEntry(dir, freshKey, entry(now + 1_000_000));
    writeEntry(dir, expiredKey, entry(now - 1_000_000));
    recordStat(dir, "hit");
    const r = run("cache", "clear");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Removed 2");
    expect(existsSync(entryPath(dir, freshKey))).toBe(false);
    expect(existsSync(entryPath(dir, expiredKey))).toBe(false);
    expect(existsSync(join(dir, "stats"))).toBe(true);
  });

  it("clear reports entries kept in use", () => {
    const dir = join(home, "mcp-cache");
    const key = resultKey(upstream, "brave_web_search", { query: "in-use" });
    writeEntry(dir, key, entry(Date.now() + 1_000_000));
    writeFileSync(lockPath(dir, key), String(process.pid));
    const r = run("cache", "clear");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Removed 0 entries; kept 1 in use");
    expect(existsSync(entryPath(dir, key))).toBe(true);
  });
});
