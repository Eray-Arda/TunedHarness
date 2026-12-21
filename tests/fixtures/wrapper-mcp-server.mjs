#!/usr/bin/env node
// Test fixture: a non-exec wrapper that stays alive while spawning the real MCP server as a
// grandchild with inherited stdio. Records both PIDs to WRAPPER_PID_FILE so tests can check
// that process-tree cleanup kills the grandchild too, not only the direct child.
// Test hooks:
//   WRAPPER_PID_FILE    JSON file to write { wrapper, child } PIDs into
//   WRAPPER_IGNORE_TERM if "1", ignore SIGTERM (tests TERM -> KILL escalation)
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pidFile = process.env.WRAPPER_PID_FILE;
if (process.env.WRAPPER_IGNORE_TERM === "1") process.on("SIGTERM", () => {});

const child = spawn(process.execPath, [resolve(here, "fake-mcp-server.mjs")], {
  stdio: "inherit",
  env: process.env,
  windowsHide: true,
});

if (pidFile) {
  writeFileSync(pidFile, `${JSON.stringify({ wrapper: process.pid, child: child.pid })}\n`);
}

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
