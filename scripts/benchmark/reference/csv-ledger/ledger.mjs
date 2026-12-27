import { parseCsv } from "./csv.mjs";
const COLUMNS = ["id", "date", "category", "description", "amount"];
function realDate(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const t = Date.parse(`${text}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === text;
}
export function parseLedger(text) {
  const { headers, rows } = parseCsv(text);
  const names = headers.map((h) => h.trim().toLowerCase());
  if (names.length !== 5 || COLUMNS.some((c) => !names.includes(c))) throw new RangeError("invalid header");
  const byId = new Map();
  for (const row of rows) {
    if (row.length !== headers.length) throw new RangeError("wrong field count");
    const get = (c) => row[names.indexOf(c)];
    const id = get("id").trim();
    const category = get("category").trim().toLowerCase();
    const date = get("date").trim();
    const amount = get("amount").trim();
    if (id === "" || category === "") throw new RangeError("empty id or category");
    if (!realDate(date)) throw new RangeError("invalid date");
    const m = /^([+-]?)(\d+)(?:\.(\d{1,2}))?$/.exec(amount);
    if (!m) throw new RangeError("invalid amount");
    const cents = BigInt(m[2]) * 100n + BigInt((m[3] ?? "").padEnd(2, "0"));
    if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("amount out of range");
    const value = Number(cents);
    byId.delete(id);
    byId.set(id, { id, date, category, description: get("description"), amountCents: m[1] === "-" && value ? -value : value });
  }
  return [...byId.values()];
}
