import { normalizeItems } from "./cart.mjs";
import { applyCoupon } from "./discount.mjs";
import { assertPercent, percentCents } from "./money.mjs";
const safe = (n) => { if (!Number.isSafeInteger(n)) throw new RangeError("overflow"); return n; };
export function priceOrder(order) {
  if (order === null || typeof order !== "object" || Array.isArray(order)) throw new TypeError("order must be an object");
  const items = normalizeItems(order.items);
  const taxRate = order.taxRate === undefined ? 0 : order.taxRate;
  assertPercent(taxRate);
  const subtotalCents = items.reduce((sum, i) => safe(sum + safe(i.priceCents * i.quantity)), 0);
  const discountCents = applyCoupon(subtotalCents, order.coupon);
  const discountedSubtotalCents = subtotalCents - discountCents;
  const taxCents = percentCents(discountedSubtotalCents, taxRate);
  const shippingCents = items.length === 0 || discountedSubtotalCents >= 5000 ? 0 : 499;
  const totalCents = safe(discountedSubtotalCents + taxCents + shippingCents);
  return { items, subtotalCents, discountCents, discountedSubtotalCents, taxCents, shippingCents, totalCents };
}
