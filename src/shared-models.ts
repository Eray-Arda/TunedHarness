import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { HarnessError } from "./errors.js";
import { harnessHome } from "./paths.js";
import { parseProfiles, type Profile } from "./config.js";

/** Path of the shared model file: `$HARNESS_HOME/models.yaml` (default `~/.harness`). */
export function modelsFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(harnessHome(env), "models.yaml");
}

/**
 * Read and validate `$HARNESS_HOME/models.yaml`. Only a missing file (ENOENT) means "no shared
 * models"; an empty or comment-only document, or `profiles:` with a null value, also means none.
 * Any other read or validation error is BAD_CONFIG naming the file.
 */
export function readSharedProfiles(env: NodeJS.ProcessEnv = process.env): Record<string, Profile> {
  const file = modelsFile(env);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new HarnessError("BAD_CONFIG", `${file}: ${(e as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    throw new HarnessError("BAD_CONFIG", `${file}: invalid YAML: ${(e as Error).message}`);
  }
  return parseProfiles(raw, file);
}
