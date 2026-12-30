import { describe, it, expect } from "vitest";
import { parseFindings } from "../src/findings.js";

function fence(value: unknown): string {
  return "```json\n" + JSON.stringify(value) + "\n```";
}

function ok(r: ReturnType<typeof parseFindings>) {
  if ("error" in r) throw new Error(`unexpected error: ${r.error}`);
  return r;
}

describe("parseFindings hardening 2: linear fence scan", () => {
  it("parses 30000 unterminated openers quickly and returns an error instead of throwing", () => {
    const text = "```json\n".repeat(30000);
    const started = process.cpuUsage(); // processor time, so a busy computer does not count
    const r = parseFindings(text);
    const used = process.cpuUsage(started);
    expect((used.user + used.system) / 1000).toBeLessThan(500);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error).toMatch(/^invalid findings JSON: /);
  });

  it("parses 30000 openers followed by a single closer quickly", () => {
    const text = "```json\n".repeat(30000) + "```";
    const started = process.cpuUsage(); // processor time, so a busy computer does not count
    const r = parseFindings(text);
    const used = process.cpuUsage(started);
    expect((used.user + used.system) / 1000).toBeLessThan(500);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error).toMatch(/^invalid findings JSON: /);
  });

  it("ignores content older than the 512 KB scan window", () => {
    const payload = { verdict: "old", findings: [{ severity: "low", title: "t", detail: "d" }] };
    const oldBlock = fence(payload);
    const filler = "x".repeat(600 * 1024);
    const r = parseFindings(`${oldBlock}\n${filler}`);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error).toMatch(/^no ```json findings block found/);
  });

  it("still finds a valid block inside the last 512 KB", () => {
    const payload = { verdict: "recent", findings: [{ severity: "low", title: "t", detail: "d" }] };
    const filler = "x".repeat(600 * 1024);
    const r = ok(parseFindings(`${filler}\n${fence(payload)}`));
    expect(r.verdict).toBe("recent");
    expect(r.findings).toEqual([{ severity: "low", title: "t", detail: "d" }]);
  });
});

describe("parseFindings hardening 2: unterminated trailing fence", () => {
  it("accepts a trailing unterminated fence whose remaining text parses as findings", () => {
    const payload = { verdict: "cut off", findings: [{ severity: "high", title: "t", detail: "d" }] };
    const text = "summary\n```json\n" + JSON.stringify(payload);
    const r = ok(parseFindings(text));
    expect(r.verdict).toBe("cut off");
    expect(r.findings).toEqual([{ severity: "high", title: "t", detail: "d" }]);
  });

  it("still applies schema validation to an unterminated trailing block", () => {
    const r = parseFindings('```json\n{"example":1}');
    expect(r).toEqual({ error: "invalid findings block: expected an object with a findings array" });
  });

  it("reports the trailing unterminated block's error and mentions the missing fence", () => {
    const text = "```json\n{not json}\n```\n\nmore prose\n```json\n{\"findings\":";
    const r = parseFindings(text);
    expect("error" in r).toBe(true);
    if ("error" in r) {
      expect(r.error).toMatch(/^invalid findings JSON: /);
      expect(r.error).toMatch(/missing closing .*fence/i);
    }
  });

  it("reports the missing closing fence for an empty trailing unterminated block", () => {
    const r = parseFindings("```json\n");
    expect("error" in r).toBe(true);
    if ("error" in r) {
      expect(r.error).toMatch(/^invalid findings JSON: /);
      expect(r.error).toMatch(/missing closing .*fence/i);
    }
  });

  it("lets an earlier valid block win over a trailing unterminated invalid block", () => {
    const first = fence({ verdict: "first", findings: [{ severity: "low", title: "a", detail: "b" }] });
    const r = ok(parseFindings(`${first}\n\n\`\`\`json\n{not json} trailing`));
    expect(r.verdict).toBe("first");
    expect(r.findings).toEqual([{ severity: "low", title: "a", detail: "b" }]);
  });
});

describe("parseFindings hardening 2: schema preference across blocks", () => {
  it("ignores a later valid-JSON block that is not a findings payload", () => {
    const valid = fence({ verdict: "real", findings: [{ severity: "high", title: "t", detail: "d" }] });
    const later = "```json\n" + JSON.stringify({ example: 1 }) + "\n```";
    const r = ok(parseFindings(`${valid}\n\n${later}`));
    expect(r.verdict).toBe("real");
    expect(r.findings).toEqual([{ severity: "high", title: "t", detail: "d" }]);
  });

  it("prefers the last payload that satisfies the findings schema", () => {
    const first = fence({ verdict: "first", findings: [{ severity: "low", title: "a", detail: "b" }] });
    const second = fence({ verdict: "second", findings: [{ severity: "low", title: "c", detail: "d" }] });
    const junk = "```json\n" + JSON.stringify({ example: 1 }) + "\n```";
    const r = ok(parseFindings(`${first}\n${second}\n${junk}`));
    expect(r.verdict).toBe("second");
    expect(r.findings).toEqual([{ severity: "low", title: "c", detail: "d" }]);
  });

  it("returns invalid findings block when no JSON block satisfies the schema", () => {
    const junk1 = "```json\n" + JSON.stringify({ example: 1 }) + "\n```";
    const junk2 = "```json\n" + JSON.stringify([1, 2, 3]) + "\n```";
    expect(parseFindings(`${junk1}\n${junk2}`)).toEqual({
      error: "invalid findings block: expected an object with a findings array",
    });
  });

  it("returns invalid findings JSON when no block parses at all", () => {
    const r = parseFindings("```json\n{nope}\n```\n```json\n[also nope\n```");
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error).toMatch(/^invalid findings JSON: /);
  });
});
