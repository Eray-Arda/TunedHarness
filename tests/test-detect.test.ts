import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectTests } from "../src/test-detect.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "th-detect-"));
  dirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}
const pkg = (test?: string): string => JSON.stringify({ name: "x", scripts: test === undefined ? {} : { test } });

describe("detectTests", () => {
  it.each([
    ["package-lock.json", "npm test"], ["pnpm-lock.yaml", "pnpm test"], ["yarn.lock", "yarn test"],
    ["bun.lock", "bun run test"], ["bun.lockb", "bun run test"],
  ])("with %s it is %s", (lock, command) => {
    expect(detectTests(repo({ "package.json": pkg("vitest run"), [lock]: "" }))?.command).toBe(command);
  });

  it("uses npm when there is no lockfile", () => {
    expect(detectTests(repo({ "package.json": pkg("node --test") }))).toEqual({ command: "npm test", copy: [] });
  });

  it("does not count npm's placeholder script or an empty one", () => {
    expect(detectTests(repo({ "package.json": pkg('echo "Error: no test specified" && exit 1') }))).toBeUndefined();
    expect(detectTests(repo({ "package.json": pkg("  ") }))).toBeUndefined();
  });

  it.each([
    [{ "Cargo.toml": "[package]\n" }, "cargo test"],
    [{ "go.mod": "module x\n" }, 'GOCACHE="$TMPDIR/go-build" go test ./...'],
    [{ "pytest.ini": "[pytest]\n" }, "pytest"],
    [{ "pyproject.toml": "[tool.pytest.ini_options]\n" }, "pytest"],
    [{ "setup.cfg": "[tool:pytest]\n" }, "pytest"],
    [{ "tox.ini": "[pytest]\n" }, "pytest"],
    [{ Makefile: "build:\n\ttrue\ntest: build\n\ttrue\n" }, "make test"],
  ] as [Record<string, string>, string][])("finds the command for %j", (files, command) => {
    expect(detectTests(repo(files))?.command).toBe(command);
  });

  it("takes package.json before a Makefile, and the Makefile when package.json has no test script", () => {
    const Makefile = "test:\n\ttrue\n";
    expect(detectTests(repo({ "package.json": pkg("vitest"), Makefile }))?.command).toBe("npm test");
    expect(detectTests(repo({ "package.json": pkg(), Makefile }))?.command).toBe("make test");
  });

  it("finds nothing, without throwing, in an empty repo or with files it cannot read", () => {
    expect(detectTests(repo({}))).toBeUndefined();
    expect(detectTests(repo({ "package.json": "{ broken" }))).toBeUndefined();
    expect(detectTests(repo({ "package.json": "[]" }))).toBeUndefined();
    expect(detectTests(repo({ "pyproject.toml": "[project]\n", Makefile: "test := 1\nlatest:\n\ttrue\n" }))).toBeUndefined();
    const odd = repo({});
    mkdirSync(join(odd, "package.json"));
    expect(detectTests(odd)).toBeUndefined();
  });

  it("copies node_modules only when it exists and the repo ignores it", () => {
    const files = { "package.json": pkg("vitest"), ".gitignore": "node_modules\n" };
    expect(detectTests(repo(files))?.copy).toEqual([]);
    const ignored = repo(files);
    mkdirSync(join(ignored, "node_modules"));
    expect(detectTests(ignored)?.copy).toEqual(["node_modules"]);
    const committed = repo({ "package.json": pkg("vitest") });
    mkdirSync(join(committed, "node_modules"));
    expect(detectTests(committed)?.copy).toEqual([]);
  });
});
