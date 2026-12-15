import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runVerification } from "../src/verify.js";

let dirs: string[] = [];
beforeEach(() => {
  dirs = [];
});
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function dir(prefix = "th-verify-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
const envWith = (extra: Record<string, string> = {}) => ({ ...process.env, ...extra });

describe("runVerification", () => {
  it("runs a passing command in the worktree and captures output", async () => {
    const cwd = dir();
    const r = await runVerification({ command: "echo verified > marker.txt && cat marker.txt", cwd, timeoutMs: 10_000, env: envWith() });
    expect(r.ok).toBe(true);
    expect(r.exitCode).toBe(0);
    expect(r.timedOut).toBe(false);
    expect(r.output).toContain("verified");
    expect(existsSync(join(cwd, "marker.txt"))).toBe(true);
  });

  it("fails with the exit code and stderr output", async () => {
    const r = await runVerification({ command: "echo boom >&2; exit 7", cwd: dir(), timeoutMs: 10_000, env: envWith() });
    expect(r.ok).toBe(false);
    expect(r.exitCode).toBe(7);
    expect(r.output).toContain("boom");
  });

  it("blocks network access", async () => {
    const r = await runVerification({
      command: "curl -sS -m 3 https://example.com -o /dev/null",
      cwd: dir(), timeoutMs: 10_000, env: envWith(),
    });
    expect(r.ok).toBe(false);
  });

  it("allows localhost binding and localhost requests for tests, while external network stays blocked", async () => {
    const script = `
      import { createServer } from "node:http";
      const server = createServer((req, res) => res.end("local-ok"));
      server.listen(0, "127.0.0.1", async () => {
        const port = server.address().port;
        const res = await fetch("http://127.0.0.1:" + port + "/");
        let external = "blocked";
        try { await fetch("https://example.com"); external = "reachable"; } catch {}
        console.log((await res.text()) + " external=" + external);
        server.close();
      });
    `;
    const cwd = dir();
    writeFileSync(join(cwd, "local-test.mjs"), script);
    const r = await runVerification({
      command: "node local-test.mjs",
      cwd, timeoutMs: 10_000, env: envWith(),
    });
    expect(r.ok).toBe(true);
    expect(r.output).toContain("local-ok");
    expect(r.output).toContain("external=blocked");
  });

  it("blocks writes outside the worktree", async () => {
    const parent = dir();
    const cwd = join(parent, "wt");
    mkdirSync(cwd);
    const outside = join(parent, "escaped.txt");
    const r = await runVerification({
      command: `echo nope > ${JSON.stringify(outside)}`,
      cwd, timeoutMs: 10_000, env: envWith(),
    });
    expect(r.ok).toBe(false);
    expect(existsSync(outside)).toBe(false);
  });

  it("blocks reads of sensitive paths under HOME", async () => {
    const fakeHome = dir("th-home-");
    mkdirSync(join(fakeHome, ".ssh"));
    const secret = join(fakeHome, ".ssh", "id_rsa");
    writeFileSync(secret, "TOP-SECRET-KEY\n");
    const r = await runVerification({
      command: `cat ${JSON.stringify(secret)}`,
      cwd: dir(), timeoutMs: 10_000, env: envWith({ HOME: fakeHome }),
    });
    expect(r.ok).toBe(false);
    expect(r.output).not.toContain("TOP-SECRET-KEY");
  });

  it("removes credential variables (including custom tokenEnv) from the command environment", async () => {
    const r = await runVerification({
      command: 'test -z "$OPENCODE_API_KEY" && test -z "$ANTHROPIC_AUTH_TOKEN" && test -z "$MY_GATEWAY_KEY" && echo clean',
      cwd: dir(), timeoutMs: 10_000,
      env: envWith({ OPENCODE_API_KEY: "sk-secret", ANTHROPIC_AUTH_TOKEN: "tok", MY_GATEWAY_KEY: "gw" }),
      secretEnvNames: ["MY_GATEWAY_KEY"],
    });
    expect(r.ok).toBe(true);
    expect(r.output).toContain("clean");
    expect(r.output).not.toContain("sk-secret");
  });

  it("times out and kills the command", async () => {
    const start = Date.now();
    const r = await runVerification({ command: "sleep 20", cwd: dir(), timeoutMs: 300, env: envWith() });
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBe(true);
    expect(Date.now() - start).toBeLessThan(4000);
  });
});
