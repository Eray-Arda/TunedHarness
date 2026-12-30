import { pathSegments } from "./path.mjs";
import { decode, put } from "./query.mjs";
export function compilePattern(pattern) {
  if (typeof pattern !== "string") throw new TypeError("pattern must be a string");
  if (!pattern.startsWith("/") || /[?#]/.test(pattern)) throw new RangeError("invalid pattern");
  const body = pattern.slice(1).replace(/\/$/, "");
  const names = new Set();
  const parts = pattern === "/" ? [] : body.split("/");
  const segments = parts.map((part, i) => {
    if (part === "") throw new RangeError("empty segment");
    if (part[0] !== ":" && part[0] !== "*") return { type: "static", value: part };
    const name = part.slice(1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || names.has(name)) throw new RangeError("invalid name");
    names.add(name);
    if (part[0] === ":") return { type: "param", name };
    if (i !== parts.length - 1) throw new RangeError("wildcard must be last");
    return { type: "wildcard", name };
  });
  return { segments };
}
export function matchCompiled(compiled, pathname) {
  const parts = pathSegments(pathname).map(decode);
  const params = {};
  let i = 0;
  for (const s of compiled.segments) {
    if (s.type === "wildcard") { put(params, s.name, parts.slice(i).join("/")); return { params }; }
    if (i >= parts.length) return null;
    if (s.type === "param") put(params, s.name, parts[i]);
    else if (s.value !== parts[i]) return null;
    i++;
  }
  return i === parts.length ? { params } : null;
}
export const matchPath = (pattern, pathname) => matchCompiled(compilePattern(pattern), pathname);
