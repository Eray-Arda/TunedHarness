function check(value) {
  if (typeof value !== "string") throw new TypeError("must be a string");
  if (!value.startsWith("/")) throw new RangeError("must start with /");
}
export function splitUrl(url) {
  check(url);
  const bare = url.split("#", 1)[0];
  const at = bare.indexOf("?");
  return at < 0 ? { pathname: bare, search: "" } : { pathname: bare.slice(0, at), search: bare.slice(at + 1) };
}
export function pathSegments(path) {
  check(path);
  return path.split("/").filter((s) => s !== "");
}
