const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
function list(value, name) {
  if (!Array.isArray(value)) throw new TypeError(`${name} must be an array`);
  for (const v of value) if (typeof v !== "string" || v.trim() === "") throw new TypeError(`bad ${name}`);
  return value;
}
export function filterEntries(entries, filters = {}) {
  if (!Array.isArray(entries)) throw new TypeError("entries must be an array");
  if (filters === null || typeof filters !== "object" || Array.isArray(filters)) throw new TypeError("filters must be an object");
  const tests = [];
  const { levels, services, method, pathPrefix } = filters;
  if (levels !== undefined) { const s = new Set(list(levels, "levels").map((l) => l.trim().toUpperCase())); tests.push((e) => s.has(String(e.level).toUpperCase())); }
  if (services !== undefined) { const s = new Set(list(services, "services")); tests.push((e) => s.has(e.service)); }
  if (method !== undefined) {
    if (typeof method !== "string") throw new TypeError("method must be a string");
    const m = method.trim().toUpperCase();
    if (!METHODS.includes(m)) throw new RangeError("unsupported method");
    tests.push((e) => e.method === m);
  }
  const bound = (key, ok, test) => {
    const v = filters[key];
    if (v === undefined) return;
    if (!ok(v)) throw new RangeError(`invalid ${key}`);
    tests.push((e) => test(e, v));
  };
  const status = (v) => Number.isInteger(v) && v >= 100 && v <= 599;
  const duration = (v) => Number.isSafeInteger(v) && v >= 0;
  bound("minStatus", status, (e, v) => e.status >= v);
  bound("maxStatus", status, (e, v) => e.status <= v);
  bound("minDurationMs", duration, (e, v) => e.durationMs >= v);
  bound("maxDurationMs", duration, (e, v) => e.durationMs <= v);
  if (pathPrefix !== undefined) {
    if (typeof pathPrefix !== "string") throw new TypeError("pathPrefix must be a string");
    if (!pathPrefix.startsWith("/")) throw new RangeError("pathPrefix must start with /");
    tests.push((e) => e.path.startsWith(pathPrefix));
  }
  return entries.filter((e) => tests.every((t) => t(e)));
}
