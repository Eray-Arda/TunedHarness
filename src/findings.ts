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
export const FINDING_CAPS = { title: 200, detail: 2000, suggestion: 1000, file: 300, verdict: 500 } as const;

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

/**
 * Find the last opening ```json fence (at the start of a line, with no tag suffix like "jsonc")
 * that yields a valid JSON parse. For each opener, candidate closers are lines containing only
 * ```; the first closer whose preceding content parses wins for that opener. Trying closers
 * makes literal backticks inside JSON string values harmless (JSON strings cannot contain raw
 * newlines, so a closing fence line can never appear inside a string).
 */
function parseJsonFence(text: string): { value: unknown } | { error: string } {
  const openRe = /^```json[ \t]*\r?\n/gim;
  const closeRe = /^```[ \t]*\r?$/gm;
  let sawOpener = false;
  let found = false;
  let value: unknown;
  let lastError: string | undefined;

  for (const open of text.matchAll(openRe)) {
    sawOpener = true;
    const contentStart = (open.index ?? 0) + open[0].length;
    const rest = text.slice(contentStart);
    let parsedThisOpener = false;
    let sawCloser = false;
    for (const close of rest.matchAll(closeRe)) {
      sawCloser = true;
      const candidate = rest.slice(0, close.index ?? 0);
      try {
        value = JSON.parse(candidate);
        found = true;
        parsedThisOpener = true;
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
      }
      if (parsedThisOpener) break;
    }
    if (!sawCloser) {
      // No closing fence; parse the remainder only to capture a diagnostic message.
      try {
        JSON.parse(rest);
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
      }
    }
  }

  if (!sawOpener) return { error: "no ```json findings block found in the final message" };
  if (!found) {
    return { error: `invalid findings JSON: ${lastError ?? "unexpected end of JSON input"}` };
  }
  return { value };
}

function normalizeSeverity(value: unknown): FindingSeverity {
  if (typeof value !== "string") return "info";
  const key = value.trim().toLowerCase();
  return (FINDING_SEVERITIES as readonly string[]).includes(key) ? (key as FindingSeverity) : "info";
}

function cap(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = max;
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

/**
 * Parse structured findings from a helper's final message. `structuredOutput` (the stream-json
 * result event's `structured_output` field) wins when present; otherwise the LAST fenced ```json
 * block in `text` whose content is valid JSON is used. Never throws: problems are returned as
 * `{ error }`.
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
      } else {
        return { error: "structured_output must be an object or a JSON string" };
      }
    }
    if (source === undefined) {
      if (typeof text !== "string") return { error: "no ```json findings block found in the final message" };
      const extracted = parseJsonFence(text);
      if ("error" in extracted) return { error: extracted.error };
      source = extracted.value;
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
      if (
        typeof parsed.data.line === "number" &&
        Number.isSafeInteger(parsed.data.line) &&
        parsed.data.line >= 1
      ) {
        finding.line = parsed.data.line;
      }
      if (typeof parsed.data.suggestion === "string") finding.suggestion = cap(parsed.data.suggestion, FINDING_CAPS.suggestion);
      items.push(finding);
      if (items.length > MAX_FINDINGS) break;
    }

    const truncated = items.length > MAX_FINDINGS;
    const findings = truncated ? items.slice(0, MAX_FINDINGS) : items;
    const trimmedVerdict = typeof top.data.verdict === "string" ? top.data.verdict.trim() : "";
    const verdict = trimmedVerdict !== "" ? cap(trimmedVerdict, FINDING_CAPS.verdict) : undefined;
    return {
      findings,
      ...(verdict !== undefined ? { verdict } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  } catch (e) {
    return { error: `could not parse findings: ${e instanceof Error ? e.message : String(e)}` };
  }
}
