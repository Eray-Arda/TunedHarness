import { parseAmount } from "./money.mjs";
export function normalizeItems(items) {
  if (!Array.isArray(items)) throw new TypeError("items must be an array");
  const bySku = new Map();
  for (const item of items) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) throw new TypeError("item must be an object");
    if (typeof item.sku !== "string" || item.sku.trim() === "") throw new RangeError("invalid sku");
    const sku = item.sku.trim();
    const priceCents = parseAmount(item.price);
    if (priceCents < 0) throw new RangeError("negative price");
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) throw new RangeError("invalid quantity");
    const seen = bySku.get(sku);
    if (seen && seen.priceCents !== priceCents) throw new RangeError("conflicting price");
    const entry = seen ?? { sku, priceCents, quantity: 0 };
    entry.quantity += item.quantity;
    if (!Number.isSafeInteger(entry.quantity) || !Number.isSafeInteger(priceCents * entry.quantity)) throw new RangeError("overflow");
    bySku.set(sku, entry);
  }
  return [...bySku.values()];
}
