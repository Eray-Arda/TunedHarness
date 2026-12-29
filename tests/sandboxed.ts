import { spawnSync } from "node:child_process";

/**
 * True inside the macOS verify sandbox, where spawning ps fails with EPERM. macOS cannot nest a
 * sandbox, so tests that launch one (sandbox-exec, bwrap) must skip there and really run elsewhere.
 */
export const sandboxed = process.platform === "darwin" && spawnSync("ps", ["-p", String(process.pid)]).error !== undefined;
