export function renderReport(summary) {
  if (summary === null || typeof summary !== "object" || Array.isArray(summary)) throw new TypeError("summary must be an object");
  const l = summary.byLevel;
  const lines = [`total=${summary.total} errors=${summary.errorCount} levels=DEBUG:${l.DEBUG},INFO:${l.INFO},WARN:${l.WARN},ERROR:${l.ERROR}`];
  for (const name of Object.keys(summary.byService).sort()) {
    const g = summary.byService[name];
    lines.push(`service=${name} count=${g.count} errors=${g.errorCount} avg=${g.avgDurationMs.toFixed(2)}ms p95=${g.p95DurationMs}ms max=${g.maxDurationMs}ms`);
  }
  return lines.join("\n");
}
