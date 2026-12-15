import { z } from "zod";

export const FINDING_SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export interface Finding {
  severity: FindingSeverity;
  title: string;
  detail: string;
  file?: string;
  line?: number;
  suggestion?: string;
}

export type ParseFindingsResult =
  | { findings: Finding[]; verdict?: string; truncated?: boolean }
  | { error: string };

export const MAX_FINDINGS = 100;
export const FINDING_CAPS = { title: 200, detail: 2000, suggestion: 1000, file: 300 } as const;

const JSON_FENCE_RE = /```json[ \t]*\r?\n?([\s\S]*?)```/gi;

const payloadSchema = z.object({
  verdict: z.unknown().optional(),
  findings: z.array(z.unknown()),
});

const findingSchema = z.object({
  severity: z.unknown().optional(),
  title: z.string(),
  detail: z.string(),
  file: z.unknown().optional(),
  line: z.unknown().optional(),
  suggestion: z.unknown().optional(),
});

function lastJsonBlock(text: string): string | undefined {
  let last: string | undefined;
  for (const m of text.matchAll(JSON_FENCE_RE)) last = m[1];
  return last;
}

function normalizeSeverity(value: unknown): FindingSeverity {
  if (typeof value !== "string") return "info";
  const key = value.trim().toLowerCase();
  return (FINDING_SEVERITIES as readonly string[]).includes(key) ? (key as FindingSeverity) : "info";
}

function cap(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

/**
 * Parse structured findings from a helper's final message. `structuredOutput` (the stream-json
 * result event's `structured_output` field) wins when present; otherwise the LAST ```json fenced
 * block in `text` is used. Never throws: problems are returned as `{ error }`.
 */
export function parseFindings(text: string | undefined, structuredOutput?: unknown): ParseFindingsResult {
  try {
    let source: unknown;
    const hasStructured = structuredOutput !== undefined && structuredOutput !== null;
    if (hasStructured) {
      if (typeof structuredOutput === "string") {
        try {
          source = JSON.parse(structuredOutput);
        } catch {
          return { error: "structured_output is not valid JSON" };
        }
      } else if (typeof structuredOutput === "object" && !Array.isArray(structuredOutput)) {
        source = structuredOutput;
      }
    }
    if (source === undefined) {
      const block = typeof text === "string" ? lastJsonBlock(text) : undefined;
      if (block === undefined) return { error: "no ```json findings block found in the final message" };
      try {
        source = JSON.parse(block);
      } catch (e) {
        return { error: `invalid findings JSON: ${(e as Error).message}` };
      }
    }
    const top = payloadSchema.safeParse(source);
    if (!top.success) {
      return { error: "invalid findings block: expected an object with a findings array" };
    }

    const items: Finding[] = [];
    for (const raw of top.data.findings) {
      const parsed = findingSchema.safeParse(raw);
      if (!parsed.success) continue;
      const { title, detail } = parsed.data;
      if (title.trim() === "") continue;
      const finding: Finding = {
        severity: normalizeSeverity(parsed.data.severity),
        title: cap(title, FINDING_CAPS.title),
        detail: cap(detail, FINDING_CAPS.detail),
      };
      if (typeof parsed.data.file === "string") finding.file = cap(parsed.data.file, FINDING_CAPS.file);
      if (typeof parsed.data.line === "number" && Number.isInteger(parsed.data.line)) finding.line = parsed.data.line;
      if (typeof parsed.data.suggestion === "string") finding.suggestion = cap(parsed.data.suggestion, FINDING_CAPS.suggestion);
      items.push(finding);
    }

    const truncated = items.length > MAX_FINDINGS;
    const findings = truncated ? items.slice(0, MAX_FINDINGS) : items;
    const verdict = typeof top.data.verdict === "string" && top.data.verdict.trim() !== ""
      ? top.data.verdict
      : undefined;
    return {
      findings,
      ...(verdict !== undefined ? { verdict } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  } catch (e) {
    return { error: `could not parse findings: ${e instanceof Error ? e.message : String(e)}` };
  }
}
