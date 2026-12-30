const JSON_TYPE = { "content-type": "application/json" };
export function handleRequest(limiter, request, now = Date.now()) {
  const found = Object.entries(request?.headers ?? {}).find(([name]) => name.toLowerCase() === "x-api-key");
  const method = String(request?.method ?? "").toUpperCase();
  const route = `${method} ${request?.path}`;
  const key = found?.[1] === undefined || found[1] === null ? "" : String(found[1]).trim();
  if (key === "") return { status: 400, headers: { ...JSON_TYPE }, body: { error: "missing api key" } };
  if (route !== "GET /quota" && route !== "POST /submit") return { status: 404, headers: { ...JSON_TYPE }, body: { error: "not found" } };
  const quota = route === "GET /quota";
  const d = quota ? limiter.peek(key, now) : limiter.consume(key, now);
  const { limit } = limiter;
  const headers = { ...JSON_TYPE, "x-ratelimit-limit": String(limit), "x-ratelimit-remaining": String(d.remaining) };
  if (quota) return { status: 200, headers, body: { allowed: d.allowed, limit, remaining: d.remaining } };
  if (d.allowed) return { status: 200, headers, body: { accepted: true, limit, remaining: d.remaining } };
  headers["retry-after"] = String(Math.ceil(d.retryAfterMs / 1000));
  return { status: 429, headers, body: { accepted: false, limit, remaining: 0, retryAfterMs: d.retryAfterMs } };
}
