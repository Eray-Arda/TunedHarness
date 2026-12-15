import { describe, it, expect } from "vitest";
import { FINDING_CAPS, MAX_FINDINGS, parseFindings } from "../src/findings.js";

function fence(value: unknown): string {
  return "```json\n" + JSON.stringify(value) + "\n```";
}

function ok(r: ReturnType<typeof parseFindings>) {
  if ("error" in r) throw new Error(`unexpected error: ${r.error}`);
  return r;
}

describe("parseFindings hardening: fence extraction", () => {
  it("parses a detail string containing literal triple backticks", () => {
    const detail = "The pattern /```json[ \\t]*/ matches a fence; bare ``` is also fine.";
    const r = ok(parseFindings(fence({
      verdict: "ok",
      findings: [{ severity: "high", title: "Regex", detail }],
    })));
    expect(r.verdict).toBe("ok");
    expect(r.findings).toEqual([{ severity: "high", title: "Regex", detail }]);
  });

  it("ignores an inline prose mention of ```json before the real block", () => {
    const payload = { verdict: "real", findings: [{ severity: "low", title: "t", detail: "d" }] };
    const text = [
      'Prose mentioning ```json inline: e.g. ```json {"verdict":"inline"} is the format.',
      "",
      fence(payload),
      "",
      "trailing prose",
    ].join("\n");
    const r = ok(parseFindings(text));
    expect(r.verdict).toBe("real");
    expect(r.findings).toHaveLength(1);
  });

  it("uses the last valid fenced block when two blocks are valid", () => {
    const first = fence({ verdict: "first", findings: [{ severity: "low", title: "a", detail: "b" }] });
    const second = fence({ verdict: "second", findings: [{ severity: "critical", title: "c", detail: "d" }] });
    const r = ok(parseFindings(`${first}\nmore text\n${second}`));
    expect(r.verdict).toBe("second");
    expect(r.findings).toEqual([{ severity: "critical", title: "c", detail: "d" }]);
  });

  it("uses the last valid block even when a later opener is invalid JSON", () => {
    const first = fence({ verdict: "first", findings: [{ severity: "low", title: "a", detail: "b" }] });
    const r = ok(parseFindings(`${first}\n\n\`\`\`json\n{not json}\n\`\`\``));
    expect(r.verdict).toBe("first");
    expect(r.findings).toEqual([{ severity: "low", title: "a", detail: "b" }]);
  });

  it("does not match ```jsonc or ```json5 fences", () => {
    const body = JSON.stringify({ findings: [] });
    expect("error" in parseFindings("```jsonc\n" + body + "\n```")).toBe(true);
    expect("error" in parseFindings("```json5\n" + body + "\n```")).toBe(true);

    const r = ok(parseFindings(
      "```jsonc\n" + JSON.stringify({ verdict: "wrong", findings: [] }) + "\n```\n" +
      fence({ verdict: "real", findings: [] }),
    ));
    expect(r.verdict).toBe("real");
  });

  it("handles CRLF line endings", () => {
    const payload = { verdict: "crlf", findings: [{ severity: "low", title: "t", detail: "d" }] };
    const text = "Prose\r\n```json\r\n" + JSON.stringify(payload) + "\r\n```\r\nMore prose\r\n";
    const r = ok(parseFindings(text));
    expect(r.verdict).toBe("crlf");
    expect(r.findings).toEqual([{ severity: "low", title: "t", detail: "d" }]);
  });

  it("parses a block at the very end of the text with no trailing newline", () => {
    const payload = { verdict: "end", findings: [{ severity: "info", title: "t", detail: "d" }] };
    const text = "intro\n```json\n" + JSON.stringify(payload) + "\n```";
    const r = ok(parseFindings(text));
    expect(r.verdict).toBe("end");
    expect(r.findings).toEqual([{ severity: "info", title: "t", detail: "d" }]);
  });

  it("still returns the invalid findings JSON error when no opener parses", () => {
    const r = parseFindings("summary\n```json\n{not json}\n```");
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error).toMatch(/^invalid findings JSON: /);
  });
});

describe("parseFindings hardening: verdict", () => {
  it("exports FINDING_CAPS.verdict = 500 and caps long verdicts", () => {
    expect(FINDING_CAPS.verdict).toBe(500);
    const r = ok(parseFindings(fence({ verdict: "v".repeat(600), findings: [] })));
    expect(r.verdict).toBe("v".repeat(500));
    expect(r.verdict).toHaveLength(500);
  });

  it("trims the verdict", () => {
    const r = ok(parseFindings(fence({ verdict: "  looks good \n", findings: [] })));
    expect(r.verdict).toBe("looks good");
  });

  it("omits a whitespace-only verdict", () => {
    const r = ok(parseFindings(fence({ verdict: "   \t\n ", findings: [] })));
    expect(r).toEqual({ findings: [] });
    expect("verdict" in r).toBe(false);
  });
});

describe("parseFindings hardening: line", () => {
  it("keeps only positive safe integers and omits invalid line values", () => {
    const r = ok(parseFindings(fence({
      findings: [
        { severity: "low", title: "zero", detail: "d", line: 0 },
        { severity: "low", title: "negative", detail: "d", line: -5 },
        { severity: "low", title: "fraction", detail: "d", line: 1.5 },
        { severity: "low", title: "huge", detail: "d", line: 1e21 },
        { severity: "low", title: "ok", detail: "d", line: 12 },
      ],
    })));
    expect(r.findings).toHaveLength(5);
    expect(r.findings.map((f) => f.title)).toEqual(["zero", "negative", "fraction", "huge", "ok"]);
    for (const f of r.findings.slice(0, 4)) {
      expect("line" in f).toBe(false);
    }
    expect(r.findings[4].line).toBe(12);
  });
});

describe("parseFindings hardening: structured_output", () => {
  it("rejects non-object, non-string structured_output instead of falling back to text", () => {
    const text = fence({ verdict: "from text", findings: [] });
    const expected = { error: "structured_output must be an object or a JSON string" };
    expect(parseFindings(text, [{ verdict: "x", findings: [] }])).toEqual(expected);
    expect(parseFindings(text, 42)).toEqual(expected);
    expect(parseFindings(text, true)).toEqual(expected);
    expect(parseFindings(text, false)).toEqual(expected);
  });

  it("still accepts a JSON string", () => {
    const payload = {
      verdict: "from string",
      findings: [{ severity: "low", title: "t", detail: "d" }],
    };
    const r = ok(parseFindings("plain prose", JSON.stringify(payload)));
    expect(r.verdict).toBe("from string");
    expect(r.findings).toEqual([{ severity: "low", title: "t", detail: "d" }]);
  });

  it("still accepts a plain object and falls back to text when null", () => {
    const structured = {
      verdict: "from object",
      findings: [{ severity: "high", title: "t", detail: "d" }],
    };
    const r = ok(parseFindings(undefined, structured));
    expect(r.verdict).toBe("from object");

    const fromText = ok(parseFindings(fence({ verdict: "from text", findings: [] }), null));
    expect(fromText.verdict).toBe("from text");
  });
});

describe("parseFindings hardening: caps", () => {
  it("does not split a surrogate pair at the cap boundary", () => {
    const emoji = "😀";
    const splitTitle = "a".repeat(199) + emoji + "b";
    const r1 = ok(parseFindings(fence({
      findings: [{ severity: "low", title: splitTitle, detail: "d" }],
    })));
    expect(r1.findings[0].title).toBe("a".repeat(199));
    expect(r1.findings[0].title).toHaveLength(199);

    const wholeTitle = "a".repeat(198) + emoji + "b";
    const r2 = ok(parseFindings(fence({
      findings: [{ severity: "low", title: wholeTitle, detail: "d" }],
    })));
    expect(r2.findings[0].title).toBe("a".repeat(198) + emoji);
    expect(r2.findings[0].title).toHaveLength(200);
  });
});

describe("parseFindings hardening: bounds", () => {
  it("collects at most MAX_FINDINGS + 1 valid items and marks truncation", () => {
    expect(MAX_FINDINGS).toBe(100);
    const many = Array.from({ length: 150 }, (_, i) => ({
      severity: "low",
      title: `t${i}`,
      detail: "d",
    }));
    const r = ok(parseFindings(fence({ findings: many })));
    expect(r.findings).toHaveLength(100);
    expect(r.findings[0].title).toBe("t0");
    expect(r.findings[99].title).toBe("t99");
    expect(r.truncated).toBe(true);
  });
});
