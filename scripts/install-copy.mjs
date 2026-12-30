#!/usr/bin/env node
// Build and install a packed copy of the harness globally, instead of `npm link`.
// A packed copy is isolated from later `npm run build`/`npm test` runs in this checkout.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const tmp = mkdtempSync(join(tmpdir(), "harness-install-"));
try {
  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
  // Built just above; skipping `prepack` keeps dist/ in place for anything running from this checkout.
  const name = execFileSync("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", tmp], {
    cwd: root, encoding: "utf8",
  }).trim().split("\n").pop().trim();
  const tgz = join(tmp, name);
  execFileSync("npm", ["install", "-g", tgz], { cwd: root, stdio: "inherit" });
  console.log(`Installed packed copy ${name} globally. Re-run this after changing the harness.`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
