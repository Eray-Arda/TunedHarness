import { percentCents } from "./money.mjs";
const COUPONS = new Map([
  ["SAVE10", { percent: 10, cap: Infinity }], ["SAVE25", { percent: 25, cap: 2000 }],
  ["WELCOME15", { percent: 15, cap: 1000 }], ["FLAT5", { flat: 500 }],
]);
export function applyCoupon(subtotalCents, coupon) {
  if (!Number.isSafeInteger(subtotalCents) || subtotalCents < 0) throw new TypeError("invalid subtotal");
  if (coupon === undefined || coupon === null) return 0;
  if (typeof coupon !== "string") throw new TypeError("coupon must be a string");
  const code = coupon.trim().toUpperCase();
  if (code === "") return 0;
  const rule = COUPONS.get(code);
  if (!rule) throw new RangeError("unknown coupon");
  const discount = rule.flat ?? Math.min(percentCents(subtotalCents, rule.percent), rule.cap);
  return Math.min(discount, subtotalCents);
}
