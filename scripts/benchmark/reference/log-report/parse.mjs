const STAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;
const bad = (what) => { throw new RangeError(`invalid ${what}`); };
export function parseLine(line) {
  if (typeof line !== "string") throw new TypeError("line must be a string");
  const parts = line.trim().split(/[ \t]+/);
  if (parts.length !== 7) bad("line");
  const [timestamp, level, service, method, path, status, duration] = parts;
  if (!STAMP.test(timestamp)) bad("timestamp");
  const epochMs = Date.parse(timestamp);
  if (!Number.isFinite(epochMs) || epochMs < 0 || new Date(epochMs).toISOString() !== timestamp.replace("Z", ".000Z")) bad("timestamp");
  if (!["DEBUG", "INFO", "WARN", "ERROR"].includes(level)) bad("level");
  if (!/^[a-z][a-z0-9-]*$/.test(service)) bad("service");
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) bad("method");
  if (!/^\/\S*$/.test(path)) bad("path");
  if (!/^[1-5]\d\d$/.test(status)) bad("status");
  const ms = /^(\d+)ms$/.exec(duration);
  if (!ms || !Number.isSafeInteger(Number(ms[1]))) bad("duration");
  return { timestamp, epochMs, level, service, method, path, status: Number(status), durationMs: Number(ms[1]) };
}
export function parseLog(text) {
  if (typeof text !== "string") throw new TypeError("text must be a string");
  const out = [];
  text.split("\n").forEach((raw, i) => {
    const line = raw.replace(/\r$/, "");
    if (line.trim() === "") return;
    try { out.push(parseLine(line)); } catch (e) { throw new RangeError(`line ${i + 1}: ${e.message}`); }
  });
  return out;
}
