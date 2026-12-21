// Every stdio MCP child receives only the selected server's credential names,
// never the inference key or another server's credentials through ambient env.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
interface WrapperConfig {
  bin: string; args: string[]; credentialNames: string[]; cwd: string; tempDir: string;
}
const config = JSON.parse(readFileSync(process.argv[2], "utf8")) as WrapperConfig;
const env: NodeJS.ProcessEnv = {};
for (const key of ["PATH", "LANG", "LC_ALL", "TERM", "TZ", ...config.credentialNames]) {
  if (process.env[key] !== undefined) env[key] = process.env[key];
}
env.HOME = config.tempDir;
env.TMPDIR = config.tempDir;
env.HARNESS_WORKTREE = config.cwd;
const child = spawn(config.bin, config.args, { cwd: config.cwd, env, stdio: "inherit" });
child.on("error", error => { process.stderr.write(`MCP child could not start: ${(error as NodeJS.ErrnoException).code ?? "error"}\n`); process.exitCode = 1; });
child.on("exit", (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => { child.kill(signal); });
