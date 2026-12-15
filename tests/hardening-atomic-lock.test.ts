import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HarnessError } from "../src/errors.js";
import { applyClaudePermissions, applyCodexPermissions } from "../src/hostperms.js";
import { tryAcquireLock, releaseLock, withLock } from "../src/lock.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "harness-hard-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("lock timeout", () => {
  it("throws a HarnessError with code LOCK_TIMEOUT", async () => {
    const file = join(tmp(), "x.lock");
    expect(tryAcquireLock(file)).toBe(true);
    try {
      await expect(withLock(file, () => 1, 50)).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });
      await expect(withLock(file, () => 1, 50)).rejects.toBeInstanceOf(HarnessError);
    } finally {
      releaseLock(file);
    }
  });
});

describe("host permission writes", () => {
  it("write complete files and leave no temp file behind", () => {
    const repo = tmp();
    applyClaudePermissions(repo, "autonomous");
    applyCodexPermissions(repo, "autonomous");
    expect(JSON.parse(readFileSync(join(repo, ".claude", "settings.local.json"), "utf8")).permissions.allow.length).toBeGreaterThan(0);
    expect(readFileSync(join(repo, ".codex", "config.toml"), "utf8")).toContain("mcp_servers");
    expect(readdirSync(join(repo, ".claude")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(readdirSync(join(repo, ".codex")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});
