export const put = (o, k, value) => Object.defineProperty(o, k, { value, enumerable: true, configurable: true, writable: true });
export function decode(text) {
  try { return decodeURIComponent(text); } catch { throw new RangeError("malformed percent-encoding"); }
}
export function parseQuery(search) {
  const out = {};
  if (search === null || search === undefined) return out;
  if (typeof search !== "string") throw new TypeError("search must be a string");
  for (const part of search.replace(/^\?/, "").split("&")) {
    if (part === "") continue;
    const at = part.indexOf("=");
    const text = (s) => decode(s.replace(/\+/g, " "));
    const key = text(at < 0 ? part : part.slice(0, at));
    const value = at < 0 ? "" : text(part.slice(at + 1));
    if (!Object.hasOwn(out, key)) put(out, key, value);
    else if (Array.isArray(out[key])) out[key].push(value);
    else put(out, key, [out[key], value]);
  }
  return out;
}
export function buildQuery(params) {
  if (params === null || typeof params !== "object" || Array.isArray(params)) throw new TypeError("params must be an object");
  const out = [];
  for (const key of Object.keys(params)) {
    const value = params[key];
    for (const v of Array.isArray(value) ? value : [value]) {
      if (v === undefined || v === null) continue;
      if (!(typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)))) throw new TypeError("invalid value");
      out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
    }
  }
  return out.join("&");
}
