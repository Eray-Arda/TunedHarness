import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/global-setup.ts"],
    setupFiles: ["tests/setup-home.ts"],
    // Many tests run dozens of git commands or start real processes. That takes about a second alone and
    // more than the default 5 s when several suites share the computer, so the limit only has to stop a hang.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
