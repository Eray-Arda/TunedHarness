import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

/** Build dist once, before any test file runs, so parallel files never race on tsc output. */
export default function setup(): void {
  execFileSync("npm", ["run", "build"], { cwd: resolve(import.meta.dirname, ".."), stdio: "ignore" });
}
