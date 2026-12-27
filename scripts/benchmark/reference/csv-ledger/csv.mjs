export function parseCsv(text) {
  if (typeof text !== "string") throw new TypeError("text must be a string");
  const s = text.replace(/^\uFEFF/, "");
  const records = [];
  let i = 0;
  const breakAt = (p) => (s[p] === "\n" ? 1 : s[p] === "\r" && s[p + 1] === "\n" ? 2 : 0);
  while (i < s.length) {
    if (breakAt(i)) { i += breakAt(i); continue; }
    const record = [];
    for (;;) {
      let field = "";
      if (s[i] === '"') {
        i++;
        for (;;) {
          if (i >= s.length) throw new SyntaxError("unterminated quoted field");
          if (s[i] === '"' && s[i + 1] === '"') { field += '"'; i += 2; continue; }
          if (s[i] === '"') { i++; break; }
          field += s[i++];
        }
        if (i < s.length && s[i] !== "," && !breakAt(i)) throw new SyntaxError("text after closing quote");
      } else {
        while (i < s.length && s[i] !== "," && !breakAt(i)) {
          if (s[i] === '"') throw new SyntaxError("stray quote");
          field += s[i++];
        }
      }
      record.push(field);
      if (s[i] === ",") { i++; continue; }
      i += breakAt(i);
      break;
    }
    records.push(record);
  }
  return { headers: records[0] ?? [], rows: records.slice(1) };
}
