import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Isolate tests from the real harness home (~/.harness): when HARNESS_HOME is unset, point it at a
// fresh temp directory for this test file and remove it afterwards. Tests that manage HARNESS_HOME
// themselves save and restore it; ones that delete it must set their own temp directory.
if (process.env.HARNESS_HOME === undefined) {
  const home = mkdtempSync(join(tmpdir(), "harness-setup-home-"));
  process.env.HARNESS_HOME = home;
  afterAll(() => rmSync(home, { recursive: true, force: true }));
}

// A helper only inherits allowlisted variables, so the fake `claude` binary of the tests gets its own
// settings the way a user passes extra ones. Tests that build an environment themselves do not see this.
process.env.HARNESS_HELPER_ENV = [
  "FAKE_MODE", "FAKE_SIDE_DIR", "FAKE_SLEEP_SEC", "FAKE_RESULT_TEXT", "FAKE_STRUCTURED_OUTPUT", "FAKE_WAIT_MS", "FAKE_TURN",
].join(",");
