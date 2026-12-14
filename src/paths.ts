import { homedir } from "node:os";
import { join } from "node:path";

/** Per-user harness directory: HARNESS_HOME or ~/.harness. */
export function harnessHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.HARNESS_HOME || join(homedir(), ".harness");
}
