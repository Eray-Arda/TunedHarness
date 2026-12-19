import { describe, it, expect, afterEach } from "vitest";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DESCRIPTION_TTL_HOURS,
  cacheSummary,
  clearCache,
  descriptionKey,
  entryPath,
  lockPath,
  normaliseArgs,
  readFresh,
  readStats,
  recordStat,
  resultKey,
  writeEntry,
  type ResultEntry,
} from "../src/mcp-cache-store.js";

let dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "th-mcp-cache-"));
  dirs.push(d);
  return d;
}

const upstream = { command: "npx", args: ["-y", "@brave/brave-search-mcp-server@2.2.0"] };

function resultEntry(expiresAt: number): ResultEntry {
  return {
    kind: "result",
    server: "brave",
    tool: "t",
    args: {},
    storedAt: expiresAt - 1000,
    expiresAt,
    result: { content: [{ type: "text", text: "ok" }] },
  };
}

describe("mcp-cache-store", () => {
  it("whitespace and listed-arg case are normalised", () => {
    expect(normaliseArgs({ query: "  React   Hooks ", country: "US" }, ["query"])).toEqual({
      query: "react hooks",
      country: "US",
    });
    expect(normaliseArgs({ query: " A \t\n B ", country: "New   Zealand" }, ["query"])).toEqual({
      query: "a b",
      country: "New Zealand",
    });
  });

  it("case is kept when the arg is not listed", () => {
    expect(normaliseArgs({ query: "React" }, [])).toEqual({ query: "React" });
    expect(normaliseArgs({ query: "React" }, ["country"])).toEqual({ query: "React" });
  });

  it("non-string and nested arguments keep identity", () => {
    expect(resultKey(upstream, "t", { query: "a", count: 5 })).not.toBe(
      resultKey(upstream, "t", { query: "a", count: 10 }),
    );
    expect(normaliseArgs({ f: { a: " x  y" } }, [])).toEqual({ f: { a: "x y" } });
    expect(normaliseArgs({ l: ["a ", "b"] }, [])).toEqual({ l: ["a", "b"] });
    expect(normaliseArgs({ n: null, b: false }, [])).toEqual({ n: null, b: false });
    expect(normaliseArgs({ f: { query: "React" } }, ["query"])).toEqual({ f: { query: "React" } });
  });

  it("key ignores argument order", () => {
    expect(resultKey(upstream, "t", { a: 1, b: 2 })).toBe(resultKey(upstream, "t", { b: 2, a: 1 }));
    expect(resultKey(upstream, "t", { o: { a: 1, b: 2 } })).toBe(
      resultKey(upstream, "t", { o: { b: 2, a: 1 } }),
    );
    expect(descriptionKey(upstream)).toBe(descriptionKey({ command: upstream.command, args: [...upstream.args] }));
  });

  it("key changes with upstream args and tool", () => {
    const bumped = { command: "npx", args: ["-y", "@brave/brave-search-mcp-server@2.3.0"] };
    expect(resultKey(upstream, "t", { q: 1 })).toMatch(/^[0-9a-f]{64}$/);
    expect(resultKey(upstream, "t", { q: 1 })).not.toBe(resultKey(bumped, "t", { q: 1 }));
    expect(resultKey(upstream, "t", { q: 1 })).not.toBe(resultKey(upstream, "u", { q: 1 }));
    expect(descriptionKey(upstream)).not.toBe(resultKey(upstream, "t", {}));
    expect(DESCRIPTION_TTL_HOURS).toBe(168);
  });

  it("readFresh respects expiresAt", () => {
    const dir = tmp();
    const key = resultKey(upstream, "t", {});
    const entry = resultEntry(1000);
    writeEntry(dir, key, entry);
    expect(readFresh<ResultEntry>(dir, key, 999)).toEqual(entry);
    expect(readFresh<ResultEntry>(dir, key, 1000)).toBeUndefined();
    expect(readFresh<ResultEntry>(dir, "0".repeat(64), 999)).toBeUndefined();
  });

  it("readFresh treats unparseable files as absent", () => {
    const dir = tmp();
    const key = "a".repeat(64);
    const file = entryPath(dir, key);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{trunc");
    expect(() => readFresh<{ expiresAt: number }>(dir, key, 0)).not.toThrow();
    expect(readFresh<{ expiresAt: number }>(dir, key, 0)).toBeUndefined();
  });

  it("writeEntry leaves no temp files", () => {
    const dir = tmp();
    const key = resultKey(upstream, "t", { q: 1 });
    writeEntry(dir, key, resultEntry(5000));
    expect(readdirSync(join(dir, key.slice(0, 2)))).toEqual([`${key}.json`]);
  });

  it("stats count per UTC day", () => {
    const dir = tmp();
    const late = Date.UTC(2026, 11, 18, 23);
    recordStat(dir, "hit", late);
    recordStat(dir, "hit", late);
    recordStat(dir, "miss", late);
    recordStat(dir, "hit", Date.UTC(2026, 11, 19, 1));
    expect(readStats(dir, 30, Date.UTC(2026, 11, 19, 2))).toEqual([
      { date: "2026-12-19", hits: 1, misses: 0 },
      { date: "2026-12-18", hits: 2, misses: 1 },
    ]);
    expect(readStats(tmp(), 30, Date.UTC(2026, 11, 19, 2))).toEqual([]);
  });

  it("clear --expired keeps fresh entries", () => {
    const dir = tmp();
    const now = Date.UTC(2026, 11, 18, 12);
    const freshKey = resultKey(upstream, "t", { q: "fresh" });
    const expiredKey = resultKey(upstream, "t", { q: "expired" });
    const brokenKey = resultKey(upstream, "t", { q: "broken" });
    writeEntry(dir, freshKey, resultEntry(now + 1000));
    writeEntry(dir, expiredKey, resultEntry(now - 1000));
    const broken = entryPath(dir, brokenKey);
    mkdirSync(dirname(broken), { recursive: true });
    writeFileSync(broken, "{trunc");
    expect(clearCache(dir, { expiredOnly: true, now })).toEqual({ removed: 2, skippedLocked: 0 });
    expect(existsSync(entryPath(dir, freshKey))).toBe(true);
    expect(existsSync(entryPath(dir, expiredKey))).toBe(false);
    expect(existsSync(broken)).toBe(false);
  });

  it("clear keeps entries guarded by a live lock and removes stale locks", () => {
    const dir = tmp();
    const keyA = resultKey(upstream, "t", { q: "a" });
    const keyB = resultKey(upstream, "t", { q: "b" });
    writeEntry(dir, keyA, resultEntry(Date.now() + 1_000_000));
    writeEntry(dir, keyB, resultEntry(Date.now() + 1_000_000));
    writeFileSync(lockPath(dir, keyA), String(process.pid));
    writeFileSync(lockPath(dir, keyB), "2147483646");
    mkdirSync(join(dir, "stats"), { recursive: true });
    const statFile = join(dir, "stats", "2026-12-18.json");
    writeFileSync(statFile, JSON.stringify({ hits: 1, misses: 0 }));
    expect(clearCache(dir, { expiredOnly: false })).toEqual({ removed: 1, skippedLocked: 1 });
    expect(existsSync(entryPath(dir, keyA))).toBe(true);
    expect(existsSync(lockPath(dir, keyA))).toBe(true);
    expect(existsSync(entryPath(dir, keyB))).toBe(false);
    expect(existsSync(lockPath(dir, keyB))).toBe(false);
    expect(readFileSync(statFile, "utf8")).toBe(JSON.stringify({ hits: 1, misses: 0 }));
  });

  it("cacheSummary counts entries and bytes", () => {
    const dir = tmp();
    const key1 = resultKey(upstream, "t", { q: 1 });
    const key2 = resultKey(upstream, "t", { q: 2 });
    const entry = resultEntry(Date.now() + 1_000_000);
    writeEntry(dir, key1, entry);
    writeEntry(dir, key2, entry);
    writeFileSync(lockPath(dir, key1), String(process.pid));
    mkdirSync(join(dir, "stats"), { recursive: true });
    writeFileSync(join(dir, "stats", "2026-12-18.json"), JSON.stringify({ hits: 1, misses: 0 }));
    const expectedBytes = statSync(entryPath(dir, key1)).size + statSync(entryPath(dir, key2)).size;
    expect(cacheSummary(dir)).toEqual({ entries: 2, bytes: expectedBytes });
    expect(cacheSummary(join(dir, "missing"))).toEqual({ entries: 0, bytes: 0 });
  });
});
