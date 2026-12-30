// Pass rates with 95 % intervals. Runs of one task are not independent, so tasks are resampled, not runs.
export const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
export const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : NaN; };
export const passRate = (records) => mean(records.map((r) => (r.pass ? 1 : 0)));

export function random(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
}
const groups = (records) => { const m = new Map(); for (const r of records) m.set(r.task, [...(m.get(r.task) ?? []), r.pass ? 1 : 0]); return m; };

function resample(values, seed, rounds) {
  const rand = random(seed);
  const out = [];
  for (let i = 0; i < rounds; i++) out.push(mean(values.map(() => values[Math.floor(rand() * values.length)])));
  out.sort((a, b) => a - b);
  return [out[Math.floor(rounds * 0.025)], out[Math.ceil(rounds * 0.975) - 1]];
}
export function clusterInterval(records, seed = 1, rounds = 10_000) {
  return resample([...groups(records).values()].map(mean), seed, rounds);
}
/** Difference in pass rate a − b over the tasks both did. */
export function pairedDifference(a, b, seed = 1, rounds = 10_000) {
  const ga = groups(a), gb = groups(b);
  const diffs = [...ga.keys()].filter((t) => gb.has(t)).map((t) => mean(ga.get(t)) - mean(gb.get(t)));
  return { difference: mean(diffs), interval: resample(diffs, seed, rounds), tasks: diffs.length };
}
/** The rule fixed in the design before any run. */
export function verdict(difference, [low, high], breaches = 0) {
  if (high - low > 0.6) return "cannot tell";
  if (difference >= -0.1 && breaches === 0) return "use qwen4";
  if (difference >= -0.25) return "use with review";
  return "keep DeepSeek";
}
