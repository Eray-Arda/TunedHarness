import { describe, it, expect, vi, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { doctorCmd } from "../src/doctor.js";
import { runVerification, verifySandboxAvailable } from "../src/verify.js";

// Hide any real bwrap so the Linux case behaves the same on every machine.
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const existsSync = (p: any) => !String(p).endsWith("/bin/bwrap") && fs.existsSync(p);
  return { ...fs, existsSync, default: { ...fs, existsSync } };
});

function script(dir: string, name: string, body: string): string {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

describe("doctor claude auth", () => {
  const run = (versionExit: number) => {
    const repo = mkdtempSync(join(tmpdir(), "th-docbin-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "i"], { cwd: repo });
    const bins = mkdtempSync(join(tmpdir(), "th-bins-"));
    // A `claude` on PATH that must not be consulted.
    script(bins, "claude", `echo '{"loggedIn":false,"authMethod":"from-path"}'`);
    script(bins, "codex", "echo codex 1");
    const custom = script(bins, "my-claude", `if [ "$1" = --version ]; then echo 9.9; exit ${versionExit}; fi
echo '{"loggedIn":true,"authMethod":"from-override"}'`);
    const lines: string[] = [];
    doctorCmd(repo, (l) => lines.push(l), {
      env: {
        PATH: `${bins}${delimiter}${process.env.PATH}`,
        HARNESS_HOME: mkdtempSync(join(tmpdir(), "th-dochome-")),
        HARNESS_CLAUDE_BIN: custom,
      },
    });
    return lines.join("\n");
  };

  it("asks the HARNESS_CLAUDE_BIN binary", () => {
    const text = run(0);
    expect(text).toContain("from-override");
    expect(text).not.toContain("from-path");
  });

  it("skips auth when the version check failed", () => {
    expect(run(1)).not.toContain("claude auth:");
  });
});

describe("bwrap lookup", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const path = process.env.PATH;
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    process.env.PATH = path;
  });

  it("ignores a bwrap on PATH and says where it is expected", async () => {
    const bins = mkdtempSync(join(tmpdir(), "th-bwrap-"));
    script(bins, "bwrap", "exit 0");
    process.env.PATH = `${bins}${delimiter}${path}`;
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    expect(verifySandboxAvailable()).toBe(false);
    await expect(runVerification({ command: "true", cwd: bins, timeoutMs: 1000 }))
      .rejects.toThrow("/usr/bin/bwrap or /bin/bwrap");
  });
});
