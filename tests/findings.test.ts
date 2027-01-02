import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFindings } from "../src/findings.js";
import { loadConfig, roleFindings, type HarnessConfig } from "../src/config.js";
import { DEFAULT_CONFIG_YAML } from "./fixtures/default-config.js";
import { buildHelperLaunch, FINDINGS_INSTRUCTIONS, HELPER_PREAMBLE, HELPER_READONLY_PREAMBLE } from "../src/profiles.js";

function fence(obj: unknown): string {
  return "```json\n" + JSON.stringify(obj) + "\n```";
}

describe("parseFindings", () => {
  it("parses the last fenced json block after prose", () => {
    const text = [
      "Some summary of the review.",
      "",
      fence({
        verdict: "One high issue found.",
        findings: [
          {
            severity: "high",
            title: "Missing test",
            file: "src/a.ts",
            line: 12,
            detail: "The error path is untested.",
            suggestion: "Add a test.",
          },
        ],
      }),
      "",
      "trailing prose",
    ].join("\n");
    expect(parseFindings(text)).toEqual({
      verdict: "One high issue found.",
      findings: [
        {
          severity: "high",
          title: "Missing test",
          file: "src/a.ts",
          line: 12,
          detail: "The error path is untested.",
          suggestion: "Add a test.",
        },
      ],
    });
  });

  it("last fenced block wins", () => {
    const first = fence({ verdict: "first", findings: [{ severity: "low", title: "a", detail: "b" }] });
    const second = fence({ verdict: "second", findings: [{ severity: "critical", title: "c", detail: "d" }] });
    const r = parseFindings(`${first}\nmore text\n${second}`);
    expect("error" in r).toBe(false);
    if ("error" in r) return;
    expect(r.verdict).toBe("second");
    expect(r.findings).toEqual([{ severity: "critical", title: "c", detail: "d" }]);
  });

  it("prefers structured_output over the text block", () => {
    const text = fence({ verdict: "text verdict", findings: [{ severity: "low", title: "text", detail: "from text" }] });
    const structuredOutput = {
      verdict: "structured verdict",
      findings: [{ severity: "medium", title: "structured", detail: "from structured_output" }],
    };
    const r = parseFindings(text, structuredOutput);
    expect("error" in r).toBe(false);
    if ("error" in r) return;
    expect(r.verdict).toBe("structured verdict");
    expect(r.findings).toEqual([{ severity: "medium", title: "structured", detail: "from structured_output" }]);
  });

  it("uses structured_output even when the text has no block", () => {
    const r = parseFindings("plain prose", {
      verdict: "fine",
      findings: [{ severity: "info", title: "note", detail: "ok" }],
    });
    expect(r).toEqual({
      verdict: "fine",
      findings: [{ severity: "info", title: "note", detail: "ok" }],
    });
  });

  it("maps unknown severities to info", () => {
    const r = parseFindings(fence({
      findings: [
        { severity: "urgent", title: "a", detail: "d" },
        { severity: "critical", title: "b", detail: "d" },
      ],
    }));
    expect("error" in r).toBe(false);
    if ("error" in r) return;
    expect(r.findings.map((f) => f.severity)).toEqual(["info", "critical"]);
  });

  it("accepts an empty findings array", () => {
    const r = parseFindings(fence({ verdict: "Nothing wrong.", findings: [] }));
    expect(r).toEqual({ verdict: "Nothing wrong.", findings: [] });
  });

  it("caps string fields and records truncation at 100 findings", () => {
    const r = parseFindings(fence({
      verdict: "many",
      findings: [{
        severity: "low",
        title: "t".repeat(300),
        file: "f".repeat(400),
        detail: "d".repeat(2500),
        suggestion: "s".repeat(1500),
      }],
    }));
    expect("error" in r).toBe(false);
    if ("error" in r) return;
    const f = r.findings[0];
    expect(f.title).toHaveLength(200);
    expect(f.file).toHaveLength(300);
    expect(f.detail).toHaveLength(2000);
    expect(f.suggestion).toHaveLength(1000);

    const many = Array.from({ length: 105 }, (_, i) => ({ severity: "low", title: `t${i}`, detail: "d" }));
    const cut = parseFindings(fence({ findings: many }));
    expect("error" in cut).toBe(false);
    if ("error" in cut) return;
    expect(cut.findings).toHaveLength(100);
    expect(cut.truncated).toBe(true);
    expect(cut.findings[0].title).toBe("t0");
    expect(cut.findings[99].title).toBe("t99");

    const exact = parseFindings(fence({ findings: many.slice(0, 100) }));
    expect("error" in exact).toBe(false);
    if ("error" in exact) return;
    expect(exact.truncated).toBeUndefined();
  });

  it("drops malformed items instead of failing", () => {
    const r = parseFindings(fence({
      findings: [
        null,
        "nope",
        { title: "missing detail" },
        { severity: "high", title: "good", detail: "kept", line: "not-a-number", suggestion: 7, file: 5 },
      ],
    }));
    expect("error" in r).toBe(false);
    if ("error" in r) return;
    expect(r.findings).toEqual([{ severity: "high", title: "good", detail: "kept" }]);
  });

  it("returns an error for invalid JSON in the block", () => {
    const r = parseFindings("summary\n```json\n{not json}\n```");
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error).toMatch(/json/i);
  });

  it("returns an error when there is no json block", () => {
    expect("error" in parseFindings("just prose")).toBe(true);
    expect("error" in parseFindings("")).toBe(true);
    expect("error" in parseFindings(undefined)).toBe(true);
    expect("error" in parseFindings("```js\n{}\n```")).toBe(true);
  });

  it("returns an error when findings is not an array or the block is not an object", () => {
    expect("error" in parseFindings(fence({ verdict: "no findings key" }))).toBe(true);
    expect("error" in parseFindings(fence({ findings: "nope" }))).toBe(true);
    expect("error" in parseFindings(fence([1, 2, 3]))).toBe(true);
    expect("error" in parseFindings("```json\nnull\n```")).toBe(true);
  });
});

describe("findings config and preamble", () => {
  function writeConfig(yaml: string): string {
    const repo = mkdtempSync(join(tmpdir(), "harness-findings-cfg-"));
    mkdirSync(join(repo, ".harness"), { recursive: true });
    writeFileSync(join(repo, ".harness", "config.yaml"), yaml);
    return repo;
  }

  it("roleFindings defaults to true for readOnly roles and false for writable ones", () => {
    expect(roleFindings({ readOnly: true })).toBe(true);
    expect(roleFindings({})).toBe(false);
    expect(roleFindings({ readOnly: false })).toBe(false);
    expect(roleFindings({ readOnly: true, findings: false })).toBe(false);
    expect(roleFindings({ findings: true })).toBe(true);
    expect(roleFindings({ readOnly: false, findings: true })).toBe(true);
  });

  it("loadConfig parses role findings and rejects non-boolean values", () => {
    const repo = writeConfig([
      "roles:",
      "  reviewer: { profile: p, readOnly: true }",
      "  quiet: { profile: p, readOnly: true, findings: false }",
      "  coder: { profile: p, findings: true }",
      "profiles:",
      "  p: { backend: anthropic, model: m }",
      "",
    ].join("\n"));
    const cfg = loadConfig(repo);
    expect(roleFindings(cfg.roles.reviewer)).toBe(true);
    expect(roleFindings(cfg.roles.quiet)).toBe(false);
    expect(roleFindings(cfg.roles.coder)).toBe(true);

    const bad = writeConfig([
      "roles:",
      "  reviewer: { profile: p, readOnly: true, findings: nope }",
      "profiles:",
      "  p: { backend: anthropic, model: m }",
      "",
    ].join("\n"));
    expect(() => loadConfig(bad)).toThrow(/findings/);
  });

  it("DEFAULT_CONFIG_YAML documents role findings", () => {
    expect(DEFAULT_CONFIG_YAML).toContain("findings");
    const cfg: HarnessConfig = loadConfig(writeConfig(DEFAULT_CONFIG_YAML));
    expect(roleFindings(cfg.roles.reviewer)).toBe(true);
    expect(roleFindings(cfg.roles.coder)).toBe(false);
  });

  it("read-only helpers are told the findings format; writable helpers are unaffected by default", () => {
    const home = mkdtempSync(join(tmpdir(), "harness-findings-home-"));
    const profile = { backend: "opencode-go" as const, model: "m1" };
    const launch = (opts: { readOnly?: boolean; findings?: boolean }) => buildHelperLaunch({
      profileName: "p", profile, role: "coder", worktree: "/wt/x", prompt: "review it",
      env: { HARNESS_HOME: home, OPENCODE_API_KEY: "k" } as NodeJS.ProcessEnv,
      effort: "high",
      ...opts,
    });
    const ro = launch({ readOnly: true });
    expect(ro.prompt.startsWith(HELPER_READONLY_PREAMBLE)).toBe(true);
    expect(ro.prompt).toContain(FINDINGS_INSTRUCTIONS);
    expect(ro.prompt).toContain("```json");
    expect(ro.prompt).toContain("verdict");
    expect(ro.prompt).toContain("findings");

    const roOff = launch({ readOnly: true, findings: false });
    expect(roOff.prompt.startsWith(HELPER_READONLY_PREAMBLE)).toBe(true);
    expect(roOff.prompt).not.toContain(FINDINGS_INSTRUCTIONS);

    const writable = launch({});
    expect(writable.prompt.startsWith(HELPER_PREAMBLE)).toBe(true);
    expect(writable.prompt).not.toContain(FINDINGS_INSTRUCTIONS);

    const writableOn = launch({ readOnly: false, findings: true });
    expect(writableOn.prompt.startsWith(HELPER_PREAMBLE)).toBe(true);
    expect(writableOn.prompt).toContain(FINDINGS_INSTRUCTIONS);
  });
});
