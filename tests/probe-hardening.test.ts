import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpTestCmd } from "../src/helper-mcp/cli-commands.js";
import { launchEnv, secretsFile } from "../src/helper-mcp/keys.js";
import { probeServer } from "../src/helper-mcp/probe.js";

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "th-probe-hard-")));
  dirs.push(dir);
  return dir;
}

const SECRET = Array.from({ length: 100 }, (_, i) => String.fromCharCode(33 + (i % 90))).join("");

async function tailOf(stderr: string): Promise<string> {
  const script = `require("fs").writeSync(2, ${JSON.stringify(stderr)}); process.exit(3);`;
  const r = await probeServer(
    { command: process.execPath, args: ["-e", script], env: ["LEAK_KEY"] },
    { LEAK_KEY: SECRET },
  );
  if (r.ok) throw new Error("expected failure");
  return r.stderrTail;
}

/** No 8-character piece of the key may survive. */
function expectNoFragment(text: string): void {
  for (let i = 0; i + 8 <= SECRET.length; i++) expect(text).not.toContain(SECRET.slice(i, i + 8));
}

describe("probe stderr redaction", () => {
  it("redacts a key straddling the tail cut", async () => {
    const tail = await tailOf(SECRET + "x".repeat(1960));
    expectNoFragment(tail);
    expect(tail.endsWith("xxx")).toBe(true);
  });

  it("drops a partial key left at the head of the bounded buffer", async () => {
    // The retained buffer is 2100 chars and starts halfway through the first key; redacting the
    // ten whole keys shrinks it below the 2000 limit, so only explicit stripping removes it.
    const tail = await tailOf("y".repeat(500) + SECRET + SECRET.repeat(10) + "x".repeat(1050));
    expectNoFragment(tail);
    expect(tail).toContain("[redacted]");
  });
});

describe("probe working directory", () => {
  const SERVER = `process.stderr.write("cwd=" + process.cwd()); process.exit(3);`;

  it("starts the server in opts.cwd", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "server.js"), SERVER);
    const r = await probeServer({ command: process.execPath, args: ["server.js"] }, {}, { cwd: dir });
    expect(r.ok ? "" : r.stderrTail).toContain(`cwd=${dir}`);
  });

  it("harness mcp test probes from the repo root", async () => {
    const repo = tmp();
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "init");
    mkdirSync(join(repo, ".harness"));
    mkdirSync(join(repo, "sub"));
    writeFileSync(join(repo, "server.js"), SERVER);
    writeFileSync(join(repo, ".harness", "config.yaml"), `roles:
  coder: { profile: p }
profiles:
  p: { backend: anthropic, model: m }
helper:
  mcpServers:
    local: { command: ${JSON.stringify(process.execPath)}, args: [server.js] }
`);
    const r = await mcpTestCmd(join(repo, "sub"), "local", () => {}, { HARNESS_HOME: tmp() });
    expect(r.ok ? "" : r.stderrTail).toContain(`cwd=${repo}`);
  });
});

describe("launchEnv", () => {
  it("an empty stored value does not override the environment", () => {
    const env = { HARNESS_HOME: tmp(), A_KEY: "from-env" };
    writeFileSync(secretsFile(env), "A_KEY=\n");
    const helper = { mcpServers: { s: { command: "x", env: ["A_KEY"] } } } as never;
    expect(launchEnv(helper, env).A_KEY).toBe("from-env");
  });
});
