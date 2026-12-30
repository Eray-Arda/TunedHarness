import { compilePattern, matchCompiled } from "./matcher.mjs";
import { splitUrl } from "./path.mjs";
import { parseQuery } from "./query.mjs";
const RANK = { static: 2, param: 1, wildcard: 0 };
function methodOf(method) {
  if (typeof method !== "string") throw new TypeError("method must be a string");
  const m = method.trim().toUpperCase();
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(m)) throw new RangeError("unsupported method");
  return m;
}
function compare(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ? RANK[a[i].type] : 3) - (b[i] ? RANK[b[i].type] : 3);
    if (d !== 0) return d;
  }
  return 0;
}
export function createRouter() {
  const routes = [];
  const router = {
    add(method, pattern, handler) {
      const m = methodOf(method);
      const compiled = compilePattern(pattern);
      if (typeof handler !== "function") throw new TypeError("handler must be a function");
      const shape = JSON.stringify(compiled.segments.map((s) => [s.type, s.value ?? null]));
      if (routes.some((r) => r.method === m && r.shape === shape)) throw new RangeError("duplicate route");
      routes.push({ method: m, compiled, shape, handler });
      return router;
    },
    match(method, url) {
      const m = methodOf(method);
      const { pathname, search } = splitUrl(url);
      const query = parseQuery(search);
      matchCompiled({ segments: [{ type: "wildcard", name: "all" }] }, pathname);
      let best = null;
      for (const route of routes) {
        if (route.method !== m) continue;
        const hit = matchCompiled(route.compiled, pathname);
        if (hit && (!best || compare(route.compiled.segments, best.route.compiled.segments) > 0)) best = { route, params: hit.params };
      }
      return best && { handler: best.route.handler, params: best.params, query, path: pathname, method: m };
    },
  };
  return router;
}
