#!/usr/bin/env node
// Regenerate docs/assets/watch.svg from the real `harness watch` renderer with sample data.
// Usage: npm run build && node scripts/render-watch-svg.mjs
import { writeFileSync } from "node:fs";
import { renderView } from "../dist/watch-view.js";

const now = Date.parse("2026-01-01T12:00:00Z");
const ago = (s) => new Date(now - s * 1000).toISOString();
const row = (id, role, state, goal, activity, extra = {}, facts = {}) => ({
  job: {
    id: `20260101-120000-${id}`, role, profileName: "go-deepseek", model: "deepseek-v4.1-flash", task: goal, goal,
    baseRef: "HEAD", branch: "", worktree: "", state, createdAt: ago(400), startedAt: ago(extra.t ?? 200),
    lastActivityAt: ago(3), ...(extra.end ? { endedAt: ago(extra.end) } : {}), ...(extra.tokens ? { tokens: extra.tokens } : {}),
  },
  activity, filesRead: facts.read ?? 0, ...(facts.live ? { liveTokens: facts.live } : {}), ...(facts.changes ? { changes: facts.changes } : {}),
  ...(facts.blocked ? { blocked: facts.blocked } : {}),
});
const tokens = (input, output) => ({ input, output, cacheRead: 0 });
const rows = [
  row("a41c", "coder", "running", "Add rate limiting to the public API", "Editing src/api/limit.ts", { t: 192 }, { live: { total: 48200, estimated: true }, changes: { files: 3, added: 142, removed: 17 } }),
  row("7f02", "coder", "running", "Move session storage to SQLite", "Running npm run lint", { t: 187 }, { live: { total: 61900, estimated: true }, changes: { files: 5, added: 208, removed: 96 } }),
  row("c9d3", "explorer", "running", "Find every caller of the old auth helper", "Reading src/auth/legacy.ts", { t: 64 }, { live: { total: 12400, estimated: true }, read: 11 }),
  row("e518", "reviewer", "queued", "Review the session storage change", "", {}, { blocked: ["20260101-120000-7f02"] }),
  row("2b6a", "coder", "done", "Document the webhook payloads", "", { t: 390, end: 210, tokens: tokens(31000, 5200) }),
];
const width = 104, height = 13;
const lines = renderView({ rows, selected: rows[0].job.id, open: false, entries: [], messages: [], truncated: false, expanded: false, scroll: 0, input: "", color: true, width, height, now, stallMs: 900000 });

const COLORS = { 30: "#6e7681", 31: "#ff7b72", 32: "#7ee787", 33: "#e3b341", 34: "#79c0ff", 35: "#d2a8ff", 36: "#76e3ea", 37: "#e6edf3", 90: "#8b949e", 91: "#ff7b72", 92: "#7ee787", 93: "#e3b341", 94: "#79c0ff", 95: "#d2a8ff", 96: "#76e3ea" };
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const cw = 8.4, lh = 21, pad = 20;
let body = "";
lines.forEach((line, i) => {
  let style = { fill: "#e6edf3" }, col = 0;
  for (const part of line.split(/(\x1b\[[\d;]*m)/)) {
    const m = /^\x1b\[([\d;]*)m$/.exec(part);
    if (m) {
      const codes = (m[1] || "0").split(";").map(Number);
      if (codes[0] === 38 && codes[1] === 2) { style.fill = `rgb(${codes.slice(2, 5)})`; continue; }
      for (const c of codes) {
        if (c === 0) style = { fill: "#e6edf3" };
        else if (c === 1) style.bold = true;
        else if (c === 2) style.fill = "#8b949e";
        else if (c === 7) style.inverse = true;
        else if (COLORS[c]) style.fill = COLORS[c];
      }
      continue;
    }
    if (!part) continue;
    const x = pad + col * cw, y = pad + (i + 1) * lh - 6;
    if (part.trim()) {
      const n = [...part].length;
      body += `<text x="${x.toFixed(1)}" y="${y}" fill="${style.fill}"${style.bold ? ' font-weight="700"' : ""} textLength="${(n * cw).toFixed(1)}" xml:space="preserve">${esc(part)}</text>\n`;
    }
    col += [...part].length;
  }
});
const w = Math.ceil(width * cw + pad * 2), h = lines.length * lh + pad * 2;
writeFileSync(new URL("../docs/assets/watch.svg", import.meta.url),
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="harness watch: three helpers running, one queued, one done" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="14">\n<rect width="100%" height="100%" rx="8" fill="#0d1117"/>\n${body}</svg>\n`);
console.log(lines.join("\n"));
