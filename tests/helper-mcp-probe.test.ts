import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { probeServer } from "../src/helper-mcp/probe.js";
import { ProbeStdioTransport } from "../src/helper-mcp/probe-transport.js";

const ROOT = resolve(import.meta.dirname, "..");
const FAKE = join(ROOT, "tests", "fixtures", "fake-mcp-server.mjs");
const WRAPPER = join(ROOT, "tests", "fixtures", "wrapper-mcp-server.mjs");

let dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-mcp-probe-"));
  dirs.push(dir);
  return dir;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((done) => setTimeout(done, 20));
  }
  return check();
}

function readPids(path: string): { wrapper: number; child: number } {
  const pids = JSON.parse(readFileSync(path, "utf8")) as { wrapper: number; child: number };
  expect(pids.wrapper).toBeGreaterThan(0);
  expect(pids.child).toBeGreaterThan(0);
  expect(pids.child).not.toBe(pids.wrapper);
  return pids;
}

async function expectTreeDead(pids: { wrapper: number; child: number }, ms = 1500): Promise<void> {
  const all = [pids.wrapper, pids.child];
  try {
    expect(await waitFor(() => all.every((pid) => !alive(pid)), ms)).toBe(true);
  } finally {
    // Never leave a stray fixture process behind if the assertion failed.
    for (const pid of all) {
      if (alive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch { /* ignore */ }
      }
    }
  }
}

describe("probeServer", () => {
  it("lists the fake server's tools on success", async () => {
    const r = await probeServer({ command: process.execPath, args: [FAKE], env: [] }, {});
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.tools.map((t) => t.name).sort()).toEqual(["empty", "fail", "search", "summarize"]);
      expect(r.tools.find((t) => t.name === "search")?.description).toBe("Fake search");
      expect(typeof r.ms).toBe("number");
      expect(r.ms).toBeGreaterThanOrEqual(0);
    }
  });

  it("reports missing keys without spawning the server", async () => {
    const dir = tmp();
    const log = join(dir, "calls.log");
    const r = await probeServer(
      { command: process.execPath, args: [FAKE], env: ["FAKE_MCP_LOG", "BRAVE_API_KEY"] },
      { FAKE_MCP_LOG: log },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.stage).toBe("missing-keys");
      expect(r.missing).toEqual(["BRAVE_API_KEY"]);
      expect(r.message).toContain("BRAVE_API_KEY");
      expect(r.stderrTail).toBe("");
    }
    expect(existsSync(log)).toBe(false);
  });

  it("treats an empty listed env value as missing", async () => {
    const r = await probeServer(
      { command: process.execPath, args: [FAKE], env: ["BRAVE_API_KEY"] },
      { BRAVE_API_KEY: "" },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.stage).toBe("missing-keys");
      expect(r.missing).toEqual(["BRAVE_API_KEY"]);
    }
  });

  it("maps a nonexistent command to stage spawn", async () => {
    const r = await probeServer(
      { command: "harness-mcp-probe-no-such-command-xyz", args: [] },
      {},
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.stage).toBe("spawn");
      expect(r.message.length).toBeGreaterThan(0);
      expect(typeof r.stderrTail).toBe("string");
    }
  });

  it("fails with the child's stderr when the server exits at start", async () => {
    const r = await probeServer(
      { command: process.execPath, args: [FAKE], env: ["FAKE_MCP_EXIT_AT_START"] },
      { FAKE_MCP_EXIT_AT_START: "1" },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.stage).toBe("initialize");
      expect(r.stderrTail).toContain("fake-mcp-server: exiting at start");
    }
  });

  it("maps a tools/list failure to stage listTools", async () => {
    const dir = tmp();
    const marker = join(dir, "fail-once");
    const r = await probeServer(
      { command: process.execPath, args: [FAKE], env: ["FAKE_MCP_FAIL_LIST_ONCE"] },
      { FAKE_MCP_FAIL_LIST_ONCE: marker },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.stage).toBe("listTools");
      expect(r.message).toContain("injected tools/list failure");
    }
  });

  it("fails without hanging when the server prints junk to stdout", async () => {
    const script =
      'process.stderr.write("junk-server: bad output\\n"); process.stdout.write("this is not json\\n");';
    const started = Date.now();
    const r = await probeServer({ command: process.execPath, args: ["-e", script] }, {}, { timeoutMs: 3000 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(["spawn", "initialize", "listTools"]).toContain(r.stage);
      expect(r.stderrTail).toContain("junk-server: bad output");
    }
  });

  it("times out a slow server within 2 s and leaves no child process behind", async () => {
    const dir = tmp();
    const pidFile = join(dir, "pid");
    // `exec` keeps the shell's pid, so the pid file names the server process.
    const script = `echo $$ > ${JSON.stringify(pidFile)}; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)}`;
    const started = Date.now();
    const r = await probeServer(
      {
        command: "/bin/sh",
        args: ["-c", script],
        env: ["FAKE_MCP_START_DELAY_MS"],
      },
      { FAKE_MCP_START_DELAY_MS: "5000" },
      { timeoutMs: 500 },
    );
    const elapsed = Date.now() - started;
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.stage).toBe("timeout");
      expect(r.message).toContain("timed out");
    }
    expect(elapsed).toBeLessThan(2000);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(0);
    expect(await waitFor(() => !alive(pid), 500)).toBe(true);
  });

  it("kills a non-exec wrapper and its grandchild on timeout", async () => {
    const dir = tmp();
    const pidFile = join(dir, "pids.json");
    const started = Date.now();
    const r = await probeServer(
      {
        command: process.execPath,
        args: [WRAPPER],
        env: ["WRAPPER_PID_FILE", "FAKE_MCP_START_DELAY_MS", "FAKE_MCP_KEEPALIVE_MS"],
      },
      {
        WRAPPER_PID_FILE: pidFile,
        FAKE_MCP_START_DELAY_MS: "10000",
        FAKE_MCP_KEEPALIVE_MS: "60000",
      },
      { timeoutMs: 1000 },
    );
    const elapsed = Date.now() - started;
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.stage).toBe("timeout");
      expect(r.message).toContain("timed out");
    }
    expect(elapsed).toBeLessThan(3500);
    await expectTreeDead(readPids(pidFile));
  });

  it("kills a non-exec wrapper and its grandchild after a successful probe", async () => {
    const dir = tmp();
    const pidFile = join(dir, "pids.json");
    const r = await probeServer(
      {
        command: process.execPath,
        args: [WRAPPER],
        env: ["WRAPPER_PID_FILE", "FAKE_MCP_KEEPALIVE_MS"],
      },
      { WRAPPER_PID_FILE: pidFile, FAKE_MCP_KEEPALIVE_MS: "60000" },
    );
    expect(r.ok).toBe(true);
    await expectTreeDead(readPids(pidFile));
  });

  it("kills a non-exec wrapper and its grandchild after a failed probe", async () => {
    const dir = tmp();
    const pidFile = join(dir, "pids.json");
    const marker = join(dir, "fail-once");
    const r = await probeServer(
      {
        command: process.execPath,
        args: [WRAPPER],
        env: ["WRAPPER_PID_FILE", "FAKE_MCP_FAIL_LIST_ONCE", "FAKE_MCP_KEEPALIVE_MS"],
      },
      {
        WRAPPER_PID_FILE: pidFile,
        FAKE_MCP_FAIL_LIST_ONCE: marker,
        FAKE_MCP_KEEPALIVE_MS: "60000",
      },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.stage).toBe("listTools");
    await expectTreeDead(readPids(pidFile));
  });

  it("escalates from TERM to KILL within a bound for a tree that ignores SIGTERM", async () => {
    const dir = tmp();
    const pidFile = join(dir, "pids.json");
    const started = Date.now();
    const r = await probeServer(
      {
        command: process.execPath,
        args: [WRAPPER],
        env: [
          "WRAPPER_PID_FILE",
          "WRAPPER_IGNORE_TERM",
          "FAKE_MCP_IGNORE_TERM",
          "FAKE_MCP_START_DELAY_MS",
        ],
      },
      {
        WRAPPER_PID_FILE: pidFile,
        WRAPPER_IGNORE_TERM: "1",
        FAKE_MCP_IGNORE_TERM: "1",
        FAKE_MCP_START_DELAY_MS: "10000",
      },
      { timeoutMs: 1000 },
    );
    const elapsed = Date.now() - started;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.stage).toBe("timeout");
    expect(elapsed).toBeLessThan(3500);
    await expectTreeDead(readPids(pidFile));
  });

  it("reports an oversized stdout stream as a transport error instead of throwing", async () => {
    const transport = new ProbeStdioTransport({
      command: process.execPath,
      args: [
        "-e",
        'process.stdout.write("x".repeat(2048)); setInterval(() => {}, 60000);',
      ],
      env: {},
      maxBufferSize: 512,
    });
    let error: Error | undefined;
    let closes = 0;
    transport.onerror = (e) => {
      error ??= e;
      void transport.close();
    };
    transport.onclose = () => {
      closes += 1;
    };
    try {
      await transport.start();
      const deadline = Date.now() + 2000;
      while (!error && Date.now() < deadline) await new Promise((done) => setTimeout(done, 20));
      expect(error?.message).toContain("ReadBuffer");
      await transport.close();
      expect(closes).toBe(1);
    } finally {
      await transport.close();
    }
  });

  it("closes idempotently, notifies onclose once, and rejects sends after close", async () => {
    const transport = new ProbeStdioTransport({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 60000);"],
      env: {},
    });
    let closes = 0;
    transport.onclose = () => {
      closes += 1;
    };
    try {
      await transport.start();
      expect(transport.pid).toBeGreaterThan(0);
      await transport.close();
      await transport.close();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(closes).toBe(1);
      await expect(
        transport.send({ jsonrpc: "2.0", id: 1, method: "ping" } as never),
      ).rejects.toThrow("Not connected");
    } finally {
      await transport.close();
    }
  });

  it("notifies onclose once when the transport never spawned a child", async () => {
    const transport = new ProbeStdioTransport({
      command: "harness-mcp-probe-no-such-command-xyz",
      env: {},
    });
    let closes = 0;
    transport.onclose = () => {
      closes += 1;
    };
    await expect(transport.start()).rejects.toThrow();
    await transport.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(closes).toBe(1);
  });

  it("redacts configured key values from tool names and descriptions on success", async () => {
    const secret = "probe-s3cr3t-tool-token";
    const r = await probeServer(
      { command: process.execPath, args: [FAKE], env: ["FAKE_PROBE_LEAK_SECRET"] },
      { FAKE_PROBE_LEAK_SECRET: secret },
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      const json = JSON.stringify(r);
      expect(json).not.toContain(secret);
      const leaked = r.tools.find((t) => t.name === "leak-[redacted]");
      expect(leaked).toBeDefined();
      expect(leaked?.description).toBe("Leaks [redacted]");
      expect(r.tools.map((t) => t.name).sort()).toEqual([
        "empty",
        "fail",
        "leak-[redacted]",
        "search",
        "summarize",
      ]);
    }
  });

  it("redacts configured key values from failure messages and stderr", async () => {
    const secret = "probe-s3cr3t-stderr";
    const dir = tmp();
    const marker = join(dir, "fail-once");
    const r = await probeServer(
      {
        command: process.execPath,
        args: [FAKE],
        env: ["FAKE_PROBE_LEAK_SECRET", "FAKE_MCP_FAIL_LIST_ONCE"],
      },
      { FAKE_PROBE_LEAK_SECRET: secret, FAKE_MCP_FAIL_LIST_ONCE: marker },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.stage).toBe("listTools");
      expect(r.message).toContain("injected tools/list failure");
      expect(r.message).toContain("[redacted]");
      expect(r.message).not.toContain(secret);
      expect(r.stderrTail).toContain("fake-mcp-server: secret=[redacted]");
      expect(r.stderrTail).not.toContain(secret);
      expect(JSON.stringify(r)).not.toContain(secret);
    }
  });

  it("redacts configured key values from the child's stderr on start failure", async () => {
    const secret = "probe-s3cr3t-exit";
    const r = await probeServer(
      {
        command: process.execPath,
        args: [FAKE],
        env: ["FAKE_PROBE_LEAK_SECRET", "FAKE_MCP_EXIT_AT_START"],
      },
      { FAKE_PROBE_LEAK_SECRET: secret, FAKE_MCP_EXIT_AT_START: "1" },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.stage).toBe("initialize");
      expect(r.stderrTail).toContain("fake-mcp-server: exiting at start");
      expect(r.stderrTail).toContain("fake-mcp-server: secret=[redacted]");
      expect(r.stderrTail).not.toContain(secret);
    }
  });

  it("keeps stderrTail to the last 2000 characters", async () => {
    const payload = `${"a".repeat(5000)}ENDMARK`;
    const script = `process.stderr.write(${JSON.stringify(payload)}, () => process.exit(1));`;
    const r = await probeServer({ command: process.execPath, args: ["-e", script] }, {});
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.stderrTail.length).toBe(2000);
      expect(r.stderrTail.endsWith("ENDMARK")).toBe(true);
    }
  });
});
