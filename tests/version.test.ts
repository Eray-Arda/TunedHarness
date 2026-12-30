import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { removeTree } from "./remove-tree.js";

const ROOT = resolve(import.meta.dirname, "..");

/** An installed copy whose package.json names another version, so a number typed into the code shows. */
describe("the version comes from package.json", () => {
  let copy: string;
  beforeAll(() => {
    copy = mkdtempSync(join(tmpdir(), "th-version-"));
    cpSync(join(ROOT, "dist"), join(copy, "dist"), { recursive: true });
    symlinkSync(join(ROOT, "node_modules"), join(copy, "node_modules"));
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    writeFileSync(join(copy, "package.json"), JSON.stringify({ ...pkg, version: "9.8.7-test" }));
  });
  afterAll(() => removeTree(copy));

  it("harness --version", () => {
    const out = execFileSync(process.execPath, [join(copy, "dist", "cli.js"), "--version"], { encoding: "utf8" });
    expect(out).toBe("9.8.7-test\n");
  });

  it("the MCP server", async () => {
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(copy, "dist", "mcp.js")], cwd: ROOT, stderr: "ignore",
    }));
    try {
      expect(client.getServerVersion()).toMatchObject({ name: "harness", version: "9.8.7-test" });
    } finally {
      await client.close();
    }
  });
});
