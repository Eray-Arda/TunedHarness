const LEVELS = ["DEBUG", "INFO", "WARN", "ERROR"];
export function aggregate(entries) {
  if (!Array.isArray(entries)) throw new TypeError("entries must be an array");
  const byLevel = { DEBUG: 0, INFO: 0, WARN: 0, ERROR: 0 };
  const groups = new Map();
  let errorCount = 0;
  for (const e of entries) {
    if (e === null || typeof e !== "object" || Array.isArray(e)) throw new TypeError("entry must be an object");
    if (!LEVELS.includes(e.level)) throw new RangeError("invalid level");
    if (typeof e.service !== "string" || e.service === "") throw new TypeError("invalid service");
    if (!Number.isInteger(e.status) || e.status < 100 || e.status > 599) throw new RangeError("invalid status");
    if (!Number.isSafeInteger(e.durationMs) || e.durationMs < 0) throw new RangeError("invalid duration");
    byLevel[e.level]++;
    if (!groups.has(e.service)) groups.set(e.service, { errors: 0, durations: [] });
    const g = groups.get(e.service);
    if (e.status >= 400) { errorCount++; g.errors++; }
    g.durations.push(e.durationMs);
  }
  const byService = {};
  for (const name of [...groups.keys()].sort()) {
    const { errors, durations } = groups.get(name);
    const sorted = [...durations].sort((a, b) => a - b);
    const n = BigInt(sorted.length);
    const sum = sorted.reduce((a, b) => a + BigInt(b), 0n);
    const value = {
      count: sorted.length, errorCount: errors, avgDurationMs: Number((sum * 200n + n) / (2n * n)) / 100,
      p95DurationMs: sorted[Math.ceil((95 * sorted.length) / 100) - 1], maxDurationMs: sorted[sorted.length - 1],
    };
    Object.defineProperty(byService, name, { value, enumerable: true, configurable: true, writable: true });
  }
  return { total: entries.length, errorCount, byLevel, byService };
}
