import { stringify } from "yaml";

/**
 * Text-level helpers for writing YAML config files without reformatting untouched lines.
 *
 * - `scalarText` serializes a scalar for splicing, quoting it safely for a flow collection when
 *   its plain form is not flow-safe (a bare `,` `}` `]` `: ` ` #` or a leading indicator would
 *   otherwise be misread as extra keys or a broken flow collection).
 * - `applySplices` replaces value ranges right-to-left so earlier ranges stay valid.
 * - `linePreservingRewrite` applies the line changes of an edited document back onto the original
 *   text, keeping the original bytes of every unchanged line; added or changed lines come from the
 *   edited document's printing. Original and printed lines are aligned in GROUPS: one original line
 *   may cover a run of printed lines (a trailing comment the printer splits onto its own line, or
 *   padding it collapses) and several original lines may cover one printed line, compared with all
 *   whitespace removed. Blank lines between two preserved neighbouring groups keep the original
 *   bytes, and the file's line ending and final newline are preserved.
 */

export interface Splice {
  start: number;
  end: number;
  text: string;
}

/** Serialize a scalar for splicing; undefined for collections or multi-line results (structural). */
export function scalarText(value: unknown, inFlow: boolean): string | undefined {
  // Collections (and Dates) are written structurally, never spliced in as a scalar.
  if (value !== null && typeof value === "object") return undefined;
  const text = stringify(value).replace(/\n$/, "");
  if (text.includes("\n")) {
    // A multi-line string inside a flow collection must stay on one line; JSON escapes are valid YAML.
    return inFlow && typeof value === "string" ? JSON.stringify(value) : undefined;
  }
  if (!inFlow || typeof value !== "string") return text;
  return isFlowSafeScalarText(text) ? text : JSON.stringify(value);
}

/** True when a plain (unquoted) scalar text is safe to place inside a flow collection. */
function isFlowSafeScalarText(text: string): boolean {
  if (text === "") return false;
  const first = text[0];
  if (first === "'" || first === '"') return true; // quoted scalars are flow-safe as they are
  if (/\s/.test(first) || /\s$/.test(text)) return false;
  if (/[,[\]{}:#]/.test(text)) return false;
  if (/[*&!|>%@`?-]/.test(first)) return false;
  return true;
}

/** Apply splices right-to-left so earlier ranges stay valid. */
export function applySplices(text: string, splices: Splice[]): string {
  const sorted = [...splices].sort((a, b) => b.start - a.start);
  let out = text;
  for (const splice of sorted) {
    out = out.slice(0, splice.start) + splice.text + out.slice(splice.end);
  }
  return out;
}

/** A run of original lines that the printer renders as a run of printed lines (equal sans whitespace). */
interface Group {
  origStart: number;
  origEnd: number; // exclusive
  printStart: number;
  printEnd: number; // exclusive
}

/** Remove all whitespace, so a line compares equal to a concatenation of printer-split lines. */
const squash = (line: string): string => line.replace(/\s+/g, "");

/** Split into lines, dropping the empty element a final newline produces. */
function splitLines(text: string, endsWithNewline: boolean): string[] {
  const lines = text.split(/\r?\n/);
  if (endsWithNewline && lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Align the original text's lines with the untouched document's printing in groups. Blank lines are
 * skipped (they are handled separately). For each original line, consume printed lines until the
 * whitespace-free text is equal, stopping as soon as it diverges; also allow several original lines
 * for one printed line, for folded or re-wrapped values. Undefined when a group cannot be formed.
 */
function correspondence(originalLines: string[], n0Lines: string[]): Group[] | undefined {
  const groups: Group[] = [];
  let o = 0;
  let n = 0;
  while (o < originalLines.length || n < n0Lines.length) {
    while (o < originalLines.length && squash(originalLines[o]) === "") o++;
    while (n < n0Lines.length && squash(n0Lines[n]) === "") n++;
    if (o >= originalLines.length && n >= n0Lines.length) break; // only blank lines were left
    if (o >= originalLines.length || n >= n0Lines.length) return undefined; // non-blank lines on one side only
    // Forward: one original line, consume printed lines until the whitespace-free text is equal.
    const target = squash(originalLines[o]);
    let concat = "";
    let k = 0;
    let matched = false;
    while (n + k < n0Lines.length) {
      concat += squash(n0Lines[n + k]);
      k++;
      if (concat === target) {
        matched = true;
        break;
      }
      if (!target.startsWith(concat)) break; // diverged: no run of printed lines can match
    }
    if (matched) {
      groups.push({ origStart: o, origEnd: o + 1, printStart: n, printEnd: n + k });
      o++;
      n += k;
      continue;
    }
    // Reverse: several original lines for one printed line (folded or re-wrapped values).
    const targetPrinted = squash(n0Lines[n]);
    let reverse = "";
    let m = 0;
    let matchedReverse = false;
    while (o + m < originalLines.length) {
      reverse += squash(originalLines[o + m]);
      m++;
      if (reverse === targetPrinted) {
        matchedReverse = true;
        break;
      }
      if (!targetPrinted.startsWith(reverse)) break;
    }
    if (matchedReverse) {
      groups.push({ origStart: o, origEnd: o + m, printStart: n, printEnd: n + 1 });
      o += m;
      n++;
      continue;
    }
    return undefined;
  }
  return groups.length > 0 ? groups : undefined;
}

/** LCS match of n1 lines against n0 lines: result[j] is the n0 index matched to n1[j], or -1. */
function lcsMatch(n0Lines: string[], n1Lines: string[]): number[] {
  const n = n0Lines.length;
  const m = n1Lines.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = n0Lines[i] === n1Lines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const result = new Array<number>(m).fill(-1);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (n0Lines[i] === n1Lines[j]) {
      result[j] = i;
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return result;
}

/**
 * Apply the line changes from the untouched document's printing (n0) to the edited document's
 * printing (n1) back onto the original text. When every printed line of a group is matched, in order
 * and consecutively, in the edited printing, the group's original lines are written byte for byte;
 * when only part of a group matches, that part comes from the edited printing. Blank lines between
 * two preserved neighbouring groups keep the original bytes (the printer collapses several blank
 * lines into one), and the file's leading and trailing blank lines are kept as they are: blank
 * lines at the start and end of the edited printing are dropped first, so they cannot appear twice.
 * The file's line ending (CRLF or LF) and its final newline are preserved.
 * Undefined when n0 does not correspond to the original text, in which case the caller uses n1.
 */
export function linePreservingRewrite(original: string, n0: string, n1: string): string | undefined {
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const endsWithNewline = original.endsWith("\n");
  const originalLines = splitLines(original, endsWithNewline);
  const n0Lines = splitLines(n0, n0.endsWith("\n"));
  const printed = splitLines(n1, n1.endsWith("\n"));
  // The original file's leading and trailing blank lines are added below, so blank lines at the
  // start and end of the edited printing are dropped to keep them from appearing twice.
  let n1Start = 0;
  let n1End = printed.length;
  while (n1Start < n1End && squash(printed[n1Start]) === "") n1Start++;
  while (n1End > n1Start && squash(printed[n1End - 1]) === "") n1End--;
  const n1Lines = printed.slice(n1Start, n1End);

  const groups = correspondence(originalLines, n0Lines);
  if (!groups) return undefined;

  const match = lcsMatch(n0Lines, n1Lines);
  const groupOfPrinted = new Map<number, number>();
  groups.forEach((g, gi) => {
    for (let i = g.printStart; i < g.printEnd; i++) groupOfPrinted.set(i, gi);
  });
  const editedOfPrinted = new Map<number, number>();
  for (let j = 0; j < n1Lines.length; j++) {
    if (match[j] !== -1) editedOfPrinted.set(match[j], j);
  }
  // A group is preserved when each of its printed lines is matched to a consecutive run of edited lines.
  const preserved = groups.map((g) => {
    let previous: number | undefined;
    for (let i = g.printStart; i < g.printEnd; i++) {
      const at = editedOfPrinted.get(i);
      if (at === undefined) return false;
      if (previous !== undefined && at !== previous + 1) return false;
      previous = at;
    }
    return true;
  });

  const out: string[] = [];
  // The blank lines around the sections belong to no group (groups cover every non-blank line),
  // so the file's leading blank lines are untouched: keep them before everything else.
  for (let o = 0; o < groups[0].origStart; o++) out.push(originalLines[o]);
  const emitted = new Set<number>();
  let previousGroup = -2; // index of the last preserved group written; -2 when none was written yet
  let buffer: string[] = [];
  let j = 0;
  while (j < n1Lines.length) {
    const printed = match[j];
    const gi = printed === -1 ? -1 : (groupOfPrinted.get(printed) ?? -1);
    if (gi !== -1 && preserved[gi] && !emitted.has(gi)) {
      const g = groups[gi];
      if (previousGroup === gi - 1 && buffer.every((line) => squash(line) === "")) {
        // Two preserved neighbouring groups: keep the original blank lines between them exactly.
        const previous = groups[previousGroup];
        for (let o = previous.origEnd; o < g.origStart; o++) out.push(originalLines[o]);
      } else {
        out.push(...buffer);
      }
      buffer = [];
      for (let o = g.origStart; o < g.origEnd; o++) out.push(originalLines[o]);
      emitted.add(gi);
      previousGroup = gi;
      while (j < n1Lines.length) {
        const next = match[j];
        if (next !== -1 && next >= g.printStart && next < g.printEnd) j++;
        else break;
      }
      continue;
    }
    buffer.push(n1Lines[j]);
    j++;
  }
  out.push(...buffer);
  // The lines after the last group are blank (every non-blank original line is in a group): the
  // file's trailing blank lines are untouched, so keep them at the end.
  const lastGroupEnd = groups[groups.length - 1].origEnd;
  for (let o = lastGroupEnd; o < originalLines.length; o++) out.push(originalLines[o]);

  let result = out.join(eol);
  if (endsWithNewline) result += eol;
  return result;
}
