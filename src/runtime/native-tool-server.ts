#!/usr/bin/env node
// Trusted stdio MCP server exposing confined, sandboxed workspace tools as `tuned_workspace`.
// Usage: native-tool-server <private-nonsecret-config.json>
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  beginShutdown,
  createWorkspaceToolServer,
  killActiveShellProcesses,
  loadNativeToolsConfig,
} from "./native-tools.js";

export {
  ALL_TOOL_NAMES,
  TOOL_NAMES,
  buildDarwinSandboxProfile,
  buildLinuxBwrapArgs,
  buildShellEnv,
  buildShellSandboxPlan,
  checkShellCommand,
  createWorkspaceToolServer,
  createWorkspaceTools,
  detectShellSandbox,
  killActiveShellProcesses,
  loadNativeToolsConfig,
  runShellProcess,
  validateNativeToolsConfig,
  vetShellSandbox,
} from "./native-tools.js";
export type {
  DetectedShellSandbox,
  NativeToolsConfig,
  ShellPolicyViolation,
  ShellRunOptions,
  ShellRunResult,
  ShellSandboxKind,
  ShellSandboxPlan,
  ShellSandboxVetting,
  ToolCallOutcome,
  ToolInvokeOptions,
  WorkspaceTools,
} from "./native-tools.js";

function configPathFromArgv(argv: string[]): string {
  let configPath: string | undefined;
  if (argv.length === 1 && !argv[0]!.startsWith("-")) {
    configPath = argv[0];
  } else if (argv.length === 2 && argv[0] === "--config" && !argv[1]!.startsWith("-")) {
    configPath = argv[1];
  }
  if (!configPath) throw new Error("usage: native-tool-server [--config] <config.json>");
  return configPath;
}

/** Parse argv, validate the config file, and serve MCP over stdio until the client closes it. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const configPath = configPathFromArgv(argv);
  const config = loadNativeToolsConfig(configPath);
  const server = createWorkspaceToolServer(config);
  const transport = new StdioServerTransport();
  let shuttingDown = false;
  let cleanup: () => boolean = () => false;

  const onExit = () => {
    killActiveShellProcesses("SIGKILL");
  };
  const onStdinEnd = () => {
    if (!cleanup()) return;
    void server.close().catch(() => {});
    // Force termination if a handle other than stdin keeps the loop alive.
    const force = setTimeout(() => process.exit(0), 500);
    force.unref();
  };
  const onSignal = (signal: NodeJS.Signals) => {
    if (!cleanup()) return;
    void server.close().catch(() => {});
    // Restore the default disposition and re-raise so the parent observes a signal exit.
    try {
      process.kill(process.pid, signal);
    } catch {
      process.exit(128);
    }
  };

  cleanup = () => {
    if (shuttingDown) return false;
    shuttingDown = true;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
    process.off("exit", onExit);
    process.stdin.off("end", onStdinEnd);
    process.stdin.off("close", onStdinEnd);
    transport.onclose = undefined;
    beginShutdown();
    killActiveShellProcesses("SIGKILL");
    return true;
  };

  transport.onclose = onStdinEnd;
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);
  process.on("exit", onExit);
  process.stdin.on("end", onStdinEnd);
  process.stdin.on("close", onStdinEnd);
  try {
    await server.connect(transport);
    if (process.stdin.readableEnded || process.stdin.destroyed) onStdinEnd();
  } catch (e) {
    cleanup();
    throw e;
  }
}

function isEntry(): boolean {
  try {
    return (
      !!process.argv[1] &&
      realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isEntry()) {
  main().catch((e) => {
    process.stderr.write(`native-tool-server: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
