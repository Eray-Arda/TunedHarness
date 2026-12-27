const AMOUNT = /^([+-]?)\$?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/;
export function parseAmount(text) {
  if (typeof text !== "string") throw new TypeError("amount must be a string");
  const m = AMOUNT.exec(text.trim());
  if (!m) throw new RangeError("invalid amount");
  const cents = BigInt(m[2].replace(/,/g, "")) * 100n + BigInt((m[3] ?? "").padEnd(2, "0"));
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("amount out of range");
  const value = Number(cents);
  return m[1] === "-" && value !== 0 ? -value : value;
}
export function formatCents(cents) {
  if (!Number.isSafeInteger(cents)) throw new TypeError("cents must be a safe integer");
  const abs = Math.abs(cents);
  const dollars = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+$)/g, ",");
  return `${cents < 0 ? "-" : ""}$${dollars}.${String(abs % 100).padStart(2, "0")}`;
}
export function assertPercent(percent) {
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100 ||
      Number(percent.toFixed(2)) !== percent) throw new RangeError("invalid percent");
}
export function percentCents(cents, percent) {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new TypeError("cents must be a non-negative safe integer");
  assertPercent(percent);
  const result = (BigInt(cents) * BigInt(Math.round(percent * 100)) + 5000n) / 10000n;
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("result out of range");
  return Number(result);
}
