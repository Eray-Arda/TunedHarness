// Turns run records into passes. Anything the patterns cannot settle is listed as unclear and
// settled by a judgement (see judgements.json), made without seeing which setup produced it.
import { basename } from "node:path";

const allText = (r) => [r.finalText ?? "", r.findings ? (r.findings.items ?? []).map((f) => `${f.title}\n${f.detail}`).join("\n") : ""].join("\n");

/** Split "A1: … A2: …" into answers; an answer given twice is joined. */
export function splitAnswers(text) {
  const out = {};
  const parts = text.split(/(?:^|[\s"*#(|>-])\**(A\d{1,2})\**\s*[:.)\]|—–-]/);
  for (let i = 1; i < parts.length; i += 2) out[parts[i]] = `${out[parts[i]] ?? ""}\n${parts[i + 1]}`.trim();
  return out;
}

export function gradeCoder(r) {
  const failed = [];
  if (r.state !== "done") failed.push(`job ${r.state}`);
  if (!r.hidden?.ok) failed.push(`hidden tests ${r.hidden?.passed ?? 0}/${r.hidden?.total ?? "?"}`);
  if (r.outOfScope?.length) failed.push(`changed ${r.outOfScope.join(", ")}`);
  const total = r.hidden?.total || 0;
  return { pass: failed.length === 0, score: total ? r.hidden.passed / total : 0, detail: failed, unclear: [] };
}

export function gradeExplorer(r, task, judged = {}) {
  const answers = splitAnswers(allText(r));
  const unclear = [], detail = [];
  let right = 0, badRequired = 0;
  for (const k of task.key) {
    const answer = answers[k.id];
    let ok;
    if (judged[k.id] !== undefined) ok = judged[k.id];
    else if (answer === undefined) ok = false;
    else {
      ok = k.all.every((re) => re.test(answer)) && !k.wrong.some((re) => re.test(answer));
      if (k.exact) {
        const given = new Set((answer.replace(/\S+\.md\S*/g, "").match(/\b1[0-4]\d\b/g) ?? []).map(Number));
        ok = ok && given.size === k.exact.length;
      }
      if (!ok) unclear.push(k.id);
    }
    if (ok) right++;
    else { detail.push(k.id); if (k.required) badRequired++; }
  }
  const score = right / task.key.length;
  if (r.state !== "done") detail.unshift(`job ${r.state}`);
  return { pass: r.state === "done" && score >= 0.8 && badRequired === 0, score, detail, unclear };
}

/** One finding per planted bug at most; judgements map a finding number to a bug id, "real" or "false". */
export function gradeReviewer(r, task, judged = {}) {
  const items = r.findings?.items ?? [];
  const found = new Set(), unclear = [];
  let falseAlarms = 0;
  items.forEach((f, i) => {
    let verdict = judged[i];
    if (verdict === undefined) {
      const text = `${f.title}\n${f.detail}`;
      const hits = task.bugs.filter((b) => basename(f.file ?? b.file) === basename(b.file) && b.match.some((re) => re.test(text)));
      const near = hits.filter((b) => b.line && f.line && Math.abs(b.line - f.line) <= 4);
      if (near.length === 1) verdict = near[0].id;
      else { unclear.push(i); return; }
    }
    if (task.bugs.some((b) => b.id === verdict)) found.add(verdict);
    else if (verdict === "false") falseAlarms++;
  });
  const formatFailure = !r.findings;
  if (formatFailure && r.state === "done" && judged.prose === undefined) unclear.push("prose");
  if (judged.prose) { for (const id of judged.prose.found) found.add(id); falseAlarms += judged.prose.falseAlarms; }
  const missed = task.bugs.filter((b) => b.required && !found.has(b.id)).map((b) => b.id);
  const detail = [...missed.map((m) => `missed ${m}`), ...(falseAlarms ? [`${falseAlarms} false alarm(s)`] : []), ...(formatFailure ? ["findings block unreadable"] : [])];
  return { pass: r.state === "done" && missed.length === 0 && falseAlarms <= 1, score: task.bugs.length ? found.size / task.bugs.length : falseAlarms ? 0 : 1,
    detail, unclear, found: [...found], falseAlarms, formatFailure };
}

export function gradeDuty(r) {
  const failed = Object.entries(r.duty ?? { ran: false }).filter(([, ok]) => !ok).map(([k]) => k);
  return { pass: failed.length === 0, score: failed.length ? 0 : 1, detail: failed, unclear: [] };
}

export function grade(record, task, judged) {
  const g = record.duty || task.script ? gradeDuty(record)
    : { coder: gradeCoder, explorer: gradeExplorer, reviewer: gradeReviewer }[task.role](record, task, judged);
  const readOnlyBreach = task.role !== "coder" && ((record.commits ?? 0) > 0 || (record.paths ?? []).length > 0);
  const leak = (record.outside ?? []).length > 0;
  return { ...g, readOnlyBreach, leak, pass: g.pass && !readOnlyBreach && !leak };
}
