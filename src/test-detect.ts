import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gitignoreState, isTracked } from "./git.js";

/** The test command a project's own files point to. Reads files only; never runs anything. */
export interface DetectedTests {
  command: string;
  /** Ignored folders the command needs in a worktree: `["node_modules"]` or nothing. */
  copy: string[];
}

const MAX_FILE_BYTES = 1024 * 1024;

function read(repoRoot: string, name: string): string | undefined {
  try {
    const file = join(repoRoot, name);
    const stat = statSync(file);
    return stat.isFile() && stat.size <= MAX_FILE_BYTES ? readFileSync(file, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

function hasTestScript(text: string | undefined): boolean {
  if (text === undefined) return false;
  try {
    const script = JSON.parse(text)?.scripts?.test;
    // `npm init` writes a script that only prints this and fails.
    return typeof script === "string" && script.trim() !== "" && !script.includes("no test specified");
  } catch {
    return false;
  }
}

/** First match wins. Undefined: no known project file names a test command. */
export function detectTests(repoRoot: string): DetectedTests | undefined {
  const has = (name: string): boolean => read(repoRoot, name) !== undefined;
  const matches = (name: string, pattern: RegExp): boolean => pattern.test(read(repoRoot, name) ?? "");
  if (hasTestScript(read(repoRoot, "package.json"))) {
    const command = has("pnpm-lock.yaml") ? "pnpm test"
      : has("yarn.lock") ? "yarn test"
        : has("bun.lock") || has("bun.lockb") ? "bun run test"
          : "npm test";
    return { command, copy: copiesNodeModules(repoRoot) ? ["node_modules"] : [] };
  }
  if (has("Cargo.toml")) return { command: "cargo test", copy: [] };
  // Go's default build cache is in the home folder, which the check's sandbox cannot write to.
  if (has("go.mod")) return { command: 'GOCACHE="$TMPDIR/go-build" go test ./...', copy: [] };
  if (
    has("pytest.ini") || matches("pyproject.toml", /^\[tool\.pytest\b/m)
    || matches("tox.ini", /^\[pytest\]/m) || matches("setup.cfg", /^\[tool:pytest\]/m)
  ) {
    return { command: "pytest", copy: [] };
  }
  if (matches("Makefile", /^test[ \t]*:(?![:=])/m)) return { command: "make test", copy: [] };
  return undefined;
}

function copiesNodeModules(repoRoot: string): boolean {
  try {
    return statSync(join(repoRoot, "node_modules")).isDirectory()
      && gitignoreState(repoRoot, "node_modules/") === "ignored"
      && !isTracked(repoRoot, "node_modules");
  } catch {
    return false;
  }
}
