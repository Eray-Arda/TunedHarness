import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { applyClaudePermissions, applyCodexPermissions } from "../src/hostperms.js";
import { HARNESS_TOOLS, ALWAYS_ALLOWED } from "../src/state.js";

const mkRepo = () => mkdtempSync(join(tmpdir(), "harness-repo-"));
const claudeFile = (r: string) => join(r, ".claude", "settings.local.json");
const readClaude = (r: string) => JSON.parse(readFileSync(claudeFile(r), "utf8"));
const MCP_MANAGEMENT_TOOLS = ["mcpList", "mcpAdd", "mcpRemove", "mcpRoles", "mcpTest"] as const;
const REGISTERED_TOOLS = [
  "dispatch", "followUp", "status", "wait", "result", "diff", "merge", "revert", "cancel", "peek", "message", "get_mode",
  ...MCP_MANAGEMENT_TOOLS,
] as const;

describe("applyClaudePermissions", () => {
  it("creates the file when absent", () => {
    const r = mkRepo();
    applyClaudePermissions(r, "supervised");
    expect(readClaude(r).permissions.allow.sort()).toEqual(
      ALWAYS_ALLOWED.map((t) => `mcp__harness__${t}`).sort(),
    );
  });
  it("preserves other keys and entries", () => {
    const r = mkRepo();
    mkdirSync(join(r, ".claude"));
    writeFileSync(claudeFile(r), JSON.stringify({ permissions: { allow: ["Bash(npm test)"] }, model: "x" }));
    applyClaudePermissions(r, "autonomous");
    const s = readClaude(r);
    expect(s.model).toBe("x");
    expect(s.permissions.allow).toContain("Bash(npm test)");
    for (const t of HARNESS_TOOLS) expect(s.permissions.allow).toContain(`mcp__harness__${t}`);
    expect("env" in s).toBe(false);
  });
  it("autonomous -> supervised removes dispatch and merge only", () => {
    const r = mkRepo();
    mkdirSync(join(r, ".claude"));
    writeFileSync(claudeFile(r), JSON.stringify({ permissions: { allow: ["Bash(npm test)"], deny: ["X"] } }));
    applyClaudePermissions(r, "autonomous");
    applyClaudePermissions(r, "supervised");
    const s = readClaude(r);
    expect(s.permissions.allow).not.toContain("mcp__harness__dispatch");
    expect(s.permissions.allow).not.toContain("mcp__harness__merge");
    expect(s.permissions.allow).toContain("mcp__harness__status");
    expect(s.permissions.allow).toContain("Bash(npm test)");
    expect(s.permissions.deny).toEqual(["X"]);
    expect("env" in s).toBe(false);
  });
  it("supervised drops a bare mcp__harness entry and tolerates non-string entries", () => {
    const r = mkRepo();
    mkdirSync(join(r, ".claude"));
    const obj = { weird: true };
    writeFileSync(claudeFile(r), JSON.stringify({ permissions: { allow: ["mcp__harness", "mcp__harness__dispatch", "mcp__other", obj] } }));
    applyClaudePermissions(r, "supervised");
    const a = readClaude(r).permissions.allow;
    expect(a).not.toContain("mcp__harness");
    expect(a).not.toContain("mcp__harness__dispatch");
    expect(a).toContain("mcp__other");
    expect(a).toContainEqual(obj);
  });
  it("does not duplicate entries on repeat", () => {
    const r = mkRepo();
    applyClaudePermissions(r, "autonomous");
    applyClaudePermissions(r, "autonomous");
    expect(readClaude(r).permissions.allow.length).toBe(HARNESS_TOOLS.length);
  });
  it("supervised drops previously allowed MCP management tools; autonomous approves all registered tools", () => {
    const r = mkRepo();
    mkdirSync(join(r, ".claude"));
    writeFileSync(
      claudeFile(r),
      JSON.stringify({ permissions: { allow: MCP_MANAGEMENT_TOOLS.map((t) => `mcp__harness__${t}`) } }),
    );
    applyClaudePermissions(r, "supervised");
    const supervised = readClaude(r).permissions.allow as string[];
    for (const t of MCP_MANAGEMENT_TOOLS) expect(supervised).not.toContain(`mcp__harness__${t}`);
    applyClaudePermissions(r, "autonomous");
    const autonomous = readClaude(r).permissions.allow as string[];
    for (const t of REGISTERED_TOOLS) expect(autonomous).toContain(`mcp__harness__${t}`);
    expect([...HARNESS_TOOLS].sort()).toEqual([...REGISTERED_TOOLS].sort());
  });
});

describe("applyCodexPermissions", () => {
  const file = (r: string) => join(r, ".codex", "config.toml");
  const read = (r: string): any => parse(readFileSync(file(r), "utf8"));
  it("supervised: only always-allowed tools auto-approved", () => {
    const r = mkRepo();
    expect(applyCodexPermissions(r, "supervised")).toEqual({ perTool: true });
    const h = read(r).mcp_servers.harness;
    expect(h.default_tools_approval_mode).toBe("prompt");
    for (const t of ALWAYS_ALLOWED) expect(h.tools[t].approval_mode).toBe("approve");
    expect(h.tools.dispatch?.approval_mode).not.toBe("approve");
    expect(h.tools.merge?.approval_mode).not.toBe("approve");
  });
  it("autonomous: all tools approved", () => {
    const r = mkRepo();
    applyCodexPermissions(r, "autonomous");
    const h = read(r).mcp_servers.harness;
    for (const t of HARNESS_TOOLS) expect(h.tools[t].approval_mode).toBe("approve");
    for (const t of MCP_MANAGEMENT_TOOLS) expect(ALWAYS_ALLOWED as readonly string[]).not.toContain(t);
  });
  it("preserves other keys and other servers; autonomous->supervised revokes", () => {
    const r = mkRepo();
    mkdirSync(join(r, ".codex"));
    writeFileSync(file(r), 'model = "gpt-x"\n[mcp_servers.other]\ncommand = "o"\n[mcp_servers.harness]\ncommand = "harness-mcp"\n');
    applyCodexPermissions(r, "autonomous");
    applyCodexPermissions(r, "supervised");
    const c = read(r);
    expect(c.model).toBe("gpt-x");
    expect(c.mcp_servers.other.command).toBe("o");
    expect(c.mcp_servers.harness.command).toBe("harness-mcp");
    expect(c.mcp_servers.harness.tools.dispatch?.approval_mode).not.toBe("approve");
  });
  it("preserves unrelated harness server fields and extra fields on known tools", () => {
    const r = mkRepo();
    mkdirSync(join(r, ".codex"));
    writeFileSync(
      file(r),
      '[mcp_servers.harness]\ncommand = "keep-me"\n'
      + '[mcp_servers.harness.tools.dispatch]\napproval_mode = "approve"\nnote = "keep-extra"\n'
      + '[mcp_servers.harness.tools.custom_tool]\napproval_mode = "approve"\n',
    );
    applyCodexPermissions(r, "supervised");
    const c = read(r);
    expect(c.mcp_servers.harness.command).toBe("keep-me");
    expect(c.mcp_servers.harness.tools.custom_tool).toBeUndefined();
    expect(c.mcp_servers.harness.tools.dispatch.approval_mode).toBe("prompt");
    expect(c.mcp_servers.harness.tools.dispatch.note).toBe("keep-extra");
    expect(c.mcp_servers.harness.tools.status.approval_mode).toBe("approve");
  });
  it("supervised prompts previously approved MCP management tools; autonomous approves all registered tools", () => {
    const r = mkRepo();
    mkdirSync(join(r, ".codex"));
    const tables = MCP_MANAGEMENT_TOOLS
      .map((t) => `[mcp_servers.harness.tools.${t}]\napproval_mode = "approve"\n`)
      .join("");
    writeFileSync(file(r), `[mcp_servers.harness]\ncommand = "harness-mcp"\n${tables}`);
    applyCodexPermissions(r, "supervised");
    const supervised = read(r).mcp_servers.harness;
    for (const t of MCP_MANAGEMENT_TOOLS) expect(supervised.tools[t].approval_mode).toBe("prompt");
    applyCodexPermissions(r, "autonomous");
    const autonomous = read(r).mcp_servers.harness;
    for (const t of REGISTERED_TOOLS) expect(autonomous.tools[t].approval_mode).toBe("approve");
  });
  it("never writes outside the repo", () => {
    const r = mkRepo();
    applyCodexPermissions(r, "supervised");
    expect(existsSync(file(r))).toBe(true);
  });
});
