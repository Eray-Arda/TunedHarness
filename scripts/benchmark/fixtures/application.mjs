// Offline benchmark fixtures: realistic multi-file Node.js repair/enhancement tasks.
// Each task carries a starter repository, a concise task prompt, a public test runner
// (tests/run.mjs) and an independently held hidden check (hidden-check.mjs, run at the
// repository root) that writes hidden-result.json { passed, total, failures: [{ name, error }] }.
// No dependencies are required; every fixture runs with plain Node.js ESM.

function packageJson(name) {
  return JSON.stringify(
    {
      name,
      private: true,
      type: "module",
      scripts: { test: "node tests/run.mjs" },
    },
    null,
    2,
  ) + "\n";
}

const GITIGNORE = ".harness/\n";

const PRICING_TASK = [
  "Repair the shopping-cart pricing engine in this repository.",
  "",
  "The required behavior is documented in README.md and exercised by 'node tests/run.mjs'.",
  "",
  "Requirements:",
  "- Change only src/money.mjs, src/discount.mjs, src/cart.mjs, and src/order.mjs.",
  "  Do not modify README.md, tests/run.mjs, package.json, or any other file.",
  "- Keep every documented export name and function signature.",
  "- Make 'node tests/run.mjs' pass and satisfy the documented behavior, including edge cases.",
  "- Do not add dependencies and do not use the network.",
  "",
  "Finish with a short summary of what you changed.",
].join("\n");

const PRICING_README = [
  "# pricing-engine",
  "",
  "Zero-dependency ESM shopping-cart pricing engine. Repair the implementation so it matches this specification.",
  "",
  "## src/money.mjs",
  "",
  "### parseAmount(text)",
  "- text must be a string; otherwise throw TypeError.",
  "- Trim surrounding whitespace. The remaining text must match: optional + or - sign, optional $, then either",
  "  plain digits or comma-grouped thousands (first group 1-3 digits followed by groups of exactly 3 digits),",
  "  then an optional decimal point followed by 1 or 2 digits. The sign, when present, comes before $.",
  "- No internal whitespace, exponents, hex, leading/trailing decimal point, more than 2 decimals, or other characters.",
  "- Returns integer cents as a Number. Negative zero is normalized to 0.",
  "- Invalid syntax or a value outside the safe-integer cent range throws RangeError.",
  "- Valid examples: '12', '12.5', '12.50', '1,234.56', '$1,234.56', '+0.99', '-5.25', '-$5.25', ' 42 '.",
  "  Invalid examples: '', ' ', '$', '1,23', '1234,567', '12.345', '1e3', '.5', '5.', '1,234,56', '1 000'.",
  "",
  "### formatCents(cents)",
  "- cents must be a safe integer Number; otherwise throw TypeError.",
  "- Returns a string with a $ sign, comma-grouped whole dollars, and exactly 2 fractional digits.",
  "- Negative values put the minus sign before $, for example -1234 becomes '-$12.34'.",
  "- Zero (including -0) formats as '$0.00'.",
  "",
  "### percentCents(cents, percent)",
  "- cents must be a non-negative safe integer; otherwise throw TypeError.",
  "- percent must be a finite Number between 0 and 100 inclusive with at most 2 decimal places;",
  "  otherwise throw RangeError.",
  "- Returns cents * percent / 100 rounded half up (0.5 rounds up) to an integer number of cents.",
  "  For example percentCents(50, 1) is 1, percentCents(10, 25) is 3, percentCents(1999, 8.25) is 165.",
  "- Throws RangeError if the result is not a safe integer.",
  "",
  "## src/discount.mjs",
  "",
  "### applyCoupon(subtotalCents, coupon)",
  "- subtotalCents must be a non-negative safe integer; otherwise throw TypeError.",
  "- undefined, null, or a string that is blank after trimming means no coupon and returns 0.",
  "- Any other non-string coupon throws TypeError.",
  "- String coupons are trimmed and matched case-insensitively against:",
  "  SAVE10: 10 percent off, no cap.",
  "  SAVE25: 25 percent off, discount capped at 2000 cents.",
  "  WELCOME15: 15 percent off, discount capped at 1000 cents.",
  "  FLAT5: fixed 500 cents off.",
  "- Percentage discounts use percentCents(subtotalCents, percent) before applying the cap.",
  "- In all cases the returned discount is never greater than subtotalCents.",
  "- An unknown non-blank code throws RangeError.",
  "",
  "## src/cart.mjs",
  "",
  "### normalizeItems(items)",
  "- items must be an array; otherwise throw TypeError. Each entry must be a non-null, non-array object; otherwise TypeError.",
  "- sku must be a string that is non-empty after trimming; otherwise throw RangeError. Use the trimmed sku.",
  "- price is passed to parseAmount; negative resulting cents throw RangeError. parseAmount errors propagate.",
  "- quantity must be a safe integer greater than or equal to 1; otherwise throw RangeError.",
  "- Entries with the same trimmed sku are merged, preserving the first-seen order. All entries for a sku must",
  "  have the same priceCents; conflicting prices throw RangeError. Merged quantities are summed and must stay",
  "  a safe integer; overflow throws RangeError. Each priceCents * quantity line total must also be a safe",
  "  integer; overflow throws RangeError.",
  "- Returns a new array of fresh objects { sku, priceCents, quantity } and does not mutate the input.",
  "",
  "## src/order.mjs",
  "",
  "### priceOrder(order)",
  "- order must be a non-null, non-array object; otherwise throw TypeError.",
  "- order.items is normalized with normalizeItems(order.items); missing or invalid items propagate its errors.",
  "- order.coupon is optional and passed to applyCoupon(subtotalCents, order.coupon).",
  "- order.taxRate is optional and defaults to 0. It must satisfy the same value rules as percent in",
  "  percentCents (finite Number from 0 to 100 with at most 2 decimals); otherwise throw RangeError.",
  "- subtotalCents is the sum of priceCents * quantity over normalized items. Line totals and running totals",
  "  must stay safe integers; otherwise throw RangeError.",
  "- discountCents = applyCoupon(subtotalCents, order.coupon).",
  "- discountedSubtotalCents = subtotalCents - discountCents.",
  "- taxCents = percentCents(discountedSubtotalCents, taxRate). Tax is applied after discount, not to shipping.",
  "- shippingCents is 0 for an empty item list, otherwise 0 when discountedSubtotalCents is at least 5000,",
  "  otherwise 499. Free shipping uses the discounted subtotal and the threshold is inclusive.",
  "- totalCents = discountedSubtotalCents + taxCents + shippingCents (must be a safe integer).",
  "- Returns { items, subtotalCents, discountCents, discountedSubtotalCents, taxCents, shippingCents, totalCents },",
  "  where items is the normalized item array. Does not mutate order.",
  "",
  "## Tests",
  "",
  "Run 'node tests/run.mjs'.",
  "",
].join("\n");

const PRICING_MONEY_STARTER = String.raw`// Money helpers. This starter implementation is incomplete and buggy.
export function parseAmount(text) {
  const cleaned = String(text).replace(/[$,]/g, "").trim();
  if (!cleaned) throw new RangeError("amount is required");
  const value = Number(cleaned);
  if (!Number.isFinite(value)) throw new RangeError("invalid amount");
  return Math.round(value * 100);
}

export function formatCents(cents) {
  return "$" + (Number(cents) / 100).toFixed(2);
}

export function percentCents(cents, percent) {
  return Math.floor((cents * percent) / 100);
}
`;

const PRICING_DISCOUNT_STARTER = String.raw`import { percentCents } from "./money.mjs";

// Coupon table. Missing caps, normalization, and validation.
const PERCENT_COUPONS = {
  SAVE10: 10,
  SAVE25: 25,
  WELCOME15: 15,
};

export function applyCoupon(subtotalCents, coupon) {
  if (!coupon) return 0;
  const code = String(coupon).trim().toUpperCase();
  if (code === "FLAT5") return 500;
  const percent = PERCENT_COUPONS[code];
  if (!percent) throw new Error("unknown coupon: " + coupon);
  return percentCents(subtotalCents, percent);
}
`;

const PRICING_CART_STARTER = String.raw`import { parseAmount } from "./money.mjs";

// Cart item normalization. Does not merge duplicates or validate fields.
export function normalizeItems(items) {
  return items.map((item) => ({
    sku: item.sku,
    priceCents: parseAmount(item.price),
    quantity: item.quantity,
  }));
}
`;

const PRICING_ORDER_STARTER = String.raw`import { normalizeItems } from "./cart.mjs";
import { applyCoupon } from "./discount.mjs";
import { percentCents } from "./money.mjs";

// Order pricing. Applies tax before discount and gets the shipping threshold wrong.
export function priceOrder(order) {
  const items = normalizeItems(order.items || []);
  let subtotalCents = 0;
  for (const item of items) subtotalCents += item.priceCents * item.quantity;
  const discountCents = applyCoupon(subtotalCents, order.coupon);
  const taxCents = percentCents(subtotalCents, order.taxRate || 0);
  const shippingCents = items.length === 0 ? 0 : subtotalCents > 5000 ? 0 : 499;
  return {
    items,
    subtotalCents,
    discountCents,
    discountedSubtotalCents: subtotalCents - discountCents,
    taxCents,
    shippingCents,
    totalCents: subtotalCents - discountCents + taxCents + shippingCents,
  };
}
`;

const PRICING_VISIBLE_TESTS = String.raw`import assert from "node:assert/strict";
import { parseAmount, formatCents, percentCents } from "../src/money.mjs";
import { applyCoupon } from "../src/discount.mjs";
import { normalizeItems } from "../src/cart.mjs";
import { priceOrder } from "../src/order.mjs";

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("ok - " + name);
  } catch (error) {
    failed += 1;
    console.error("not ok - " + name);
    console.error(error && error.stack ? error.stack : String(error));
  }
}

test("parseAmount parses basic decimal and signed amounts", () => {
  assert.equal(parseAmount("12"), 1200);
  assert.equal(parseAmount("12.5"), 1250);
  assert.equal(parseAmount("12.50"), 1250);
  assert.equal(parseAmount("+0.99"), 99);
  assert.equal(parseAmount("-5.25"), -525);
});

test("parseAmount handles dollar signs and grouped thousands", () => {
  assert.equal(parseAmount("$1,234.56"), 123456);
  assert.equal(parseAmount("-$5.25"), -525);
  assert.equal(parseAmount(" 42 "), 4200);
});

test("parseAmount rejects malformed amounts", () => {
  for (const bad of ["", " ", "$", "1,23", "12.345", "1e3", ".5", "5."]) {
    assert.throws(() => parseAmount(bad), RangeError, JSON.stringify(bad));
  }
  assert.throws(() => parseAmount(12), TypeError);
});

test("formatCents formats negative, grouped, and zero values", () => {
  assert.equal(formatCents(0), "$0.00");
  assert.equal(formatCents(5), "$0.05");
  assert.equal(formatCents(123456), "$1,234.56");
  assert.equal(formatCents(-1234), "-$12.34");
  assert.throws(() => formatCents(12.5), TypeError);
});

test("percentCents rounds half up", () => {
  assert.equal(percentCents(50, 1), 1);
  assert.equal(percentCents(10, 25), 3);
  assert.equal(percentCents(1999, 8.25), 165);
});

test("applyCoupon applies caps, fixed discounts, and case-insensitive codes", () => {
  assert.equal(applyCoupon(10000, "save25"), 2000);
  assert.equal(applyCoupon(100000, "SAVE25"), 2000);
  assert.equal(applyCoupon(20000, " welcome15 "), 1000);
  assert.equal(applyCoupon(300, "FLAT5"), 300);
  assert.equal(applyCoupon(1000, "  "), 0);
  assert.throws(() => applyCoupon(1000, "BOGUS"), RangeError);
});

test("normalizeItems merges duplicate skus and preserves order", () => {
  const input = [
    { sku: " book ", price: "2.50", quantity: 2 },
    { sku: "pen", price: "1", quantity: 1 },
    { sku: "book", price: "2.50", quantity: 3 },
  ];
  assert.deepEqual(normalizeItems(input), [
    { sku: "book", priceCents: 250, quantity: 5 },
    { sku: "pen", priceCents: 100, quantity: 1 },
  ]);
  assert.throws(() => normalizeItems([
    { sku: "book", price: "2.50", quantity: 1 },
    { sku: "book", price: "3.00", quantity: 1 },
  ]), RangeError);
});

test("priceOrder combines discount, tax, shipping, and total", () => {
  const order = {
    items: [{ sku: "book", price: "20", quantity: 2 }],
    coupon: "SAVE10",
    taxRate: 8.25,
  };
  assert.deepEqual(priceOrder(order), {
    items: [{ sku: "book", priceCents: 2000, quantity: 2 }],
    subtotalCents: 4000,
    discountCents: 400,
    discountedSubtotalCents: 3600,
    taxCents: 297,
    shippingCents: 499,
    totalCents: 4396,
  });
});

test("priceOrder uses the discounted subtotal for the free-shipping threshold", () => {
  const fullPrice = priceOrder({ items: [{ sku: "lamp", price: "50", quantity: 1 }] });
  assert.equal(fullPrice.discountedSubtotalCents, 5000);
  assert.equal(fullPrice.shippingCents, 0);
  assert.equal(fullPrice.totalCents, 5000);

  const discounted = priceOrder({
    items: [{ sku: "lamp", price: "50", quantity: 1 }],
    coupon: "FLAT5",
  });
  assert.equal(discounted.discountedSubtotalCents, 4500);
  assert.equal(discounted.shippingCents, 499);
  assert.equal(discounted.totalCents, 4999);

  const empty = priceOrder({ items: [] });
  assert.deepEqual(empty, {
    items: [],
    subtotalCents: 0,
    discountCents: 0,
    discountedSubtotalCents: 0,
    taxCents: 0,
    shippingCents: 0,
    totalCents: 0,
  });
});

console.log(passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
`;

const PRICING_HIDDEN = String.raw`import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { parseAmount, formatCents, percentCents } from "./src/money.mjs";
import { applyCoupon } from "./src/discount.mjs";
import { normalizeItems } from "./src/cart.mjs";
import { priceOrder } from "./src/order.mjs";

const results = [];

function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

check("parseAmount handles signs, dollars, grouping, and negative zero", () => {
  assert.equal(parseAmount("0"), 0);
  assert.equal(parseAmount("-0.00"), 0);
  assert.ok(Object.is(parseAmount("-0.00"), 0));
  assert.equal(parseAmount("+$1,000"), 100000);
  assert.equal(parseAmount("-1234567.8"), -123456780);
  assert.equal(parseAmount("\t 1,234.05 \n"), 123405);
  assert.equal(parseAmount("0.1"), 10);
});

check("parseAmount rejects malformed syntax and non-strings", () => {
  for (const bad of [
    "", "   ", "$", "-", "+", "+$", "-$", ".5", "5.", "1.", "1..2",
    "1,23", "1234,567", "1,234,56", ",123", "1,234.567", "1e3", "0x10",
    "Infinity", "NaN", "1 000", "--1", "$-5", "5$", "1,234,5678", "12,34",
  ]) {
    assert.throws(() => parseAmount(bad), RangeError, JSON.stringify(bad));
  }
  for (const bad of [5, null, undefined, {}, ["1"], true]) {
    assert.throws(() => parseAmount(bad), TypeError);
  }
});

check("formatCents formats safely and rejects non-integers", () => {
  assert.equal(formatCents(0), "$0.00");
  assert.equal(formatCents(-0), "$0.00");
  assert.equal(formatCents(1), "$0.01");
  assert.equal(formatCents(-1), "-$0.01");
  assert.equal(formatCents(999), "$9.99");
  assert.equal(formatCents(100000000), "$1,000,000.00");
  assert.equal(formatCents(-123456789), "-$1,234,567.89");
  for (const bad of [12.5, "100", NaN, Infinity, null, undefined, 2 ** 53]) {
    assert.throws(() => formatCents(bad), TypeError);
  }
});

check("percentCents rounds half up and validates inputs", () => {
  assert.equal(percentCents(0, 8.25), 0);
  assert.equal(percentCents(50, 1), 1);
  assert.equal(percentCents(10, 25), 3);
  assert.equal(percentCents(1999, 8.25), 165);
  assert.equal(percentCents(1, 0.5), 0);
  assert.equal(percentCents(100, 0.5), 1);
  assert.equal(percentCents(333, 15), 50);
  assert.equal(percentCents(700, 100), 700);
  assert.throws(() => percentCents(-1, 10), TypeError);
  assert.throws(() => percentCents(1.5, 10), TypeError);
  assert.throws(() => percentCents("100", 10), TypeError);
  for (const bad of [-0.1, 100.01, 8.125, NaN, Infinity, "8", null]) {
    assert.throws(() => percentCents(1000, bad), RangeError, String(bad));
  }
});

check("applyCoupon handles caps, clamping, normalization, and blanks", () => {
  assert.equal(applyCoupon(1000, undefined), 0);
  assert.equal(applyCoupon(1000, null), 0);
  assert.equal(applyCoupon(1000, ""), 0);
  assert.equal(applyCoupon(1000, "   "), 0);
  assert.equal(applyCoupon(999, "SAVE10"), 100);
  assert.equal(applyCoupon(5, "SAVE10"), 1);
  assert.equal(applyCoupon(4, "SAVE10"), 0);
  assert.equal(applyCoupon(6000, "  save25 "), 1500);
  assert.equal(applyCoupon(10000, "SAVE25"), 2000);
  assert.equal(applyCoupon(100000, "SAVE25"), 2000);
  assert.equal(applyCoupon(3333, "WELCOME15"), 500);
  assert.equal(applyCoupon(20000, "welcome15"), 1000);
  assert.equal(applyCoupon(500, "FLAT5"), 500);
  assert.equal(applyCoupon(300, "flat5"), 300);
  assert.equal(applyCoupon(10000, "FLAT5"), 500);
  assert.throws(() => applyCoupon(-1, "SAVE10"), TypeError);
  assert.throws(() => applyCoupon(1.5, "SAVE10"), TypeError);
  assert.throws(() => applyCoupon(1000, 10), TypeError);
  assert.throws(() => applyCoupon(1000, "BOGUS"), RangeError);
});

check("normalizeItems merges duplicates, preserves order, and does not mutate input", () => {
  const input = [
    { sku: " b ", price: "1.10", quantity: 2 },
    { sku: "a", price: "0.50", quantity: 1 },
    { sku: "b", price: "1.10", quantity: 3 },
    { sku: "c", price: "0", quantity: 7 },
    { sku: "b", price: "1.10", quantity: 1 },
  ];
  const snapshot = JSON.parse(JSON.stringify(input));
  const result = normalizeItems(input);
  assert.deepEqual(result, [
    { sku: "b", priceCents: 110, quantity: 6 },
    { sku: "a", priceCents: 50, quantity: 1 },
    { sku: "c", priceCents: 0, quantity: 7 },
  ]);
  assert.deepEqual(input, snapshot);
  assert.deepEqual(normalizeItems([]), []);
});

check("normalizeItems validates every field", () => {
  assert.throws(() => normalizeItems("items"), TypeError);
  assert.throws(() => normalizeItems([null]), TypeError);
  assert.throws(() => normalizeItems([[]]), TypeError);
  for (const sku of ["", "   ", 5, null]) {
    assert.throws(() => normalizeItems([{ sku, price: "1", quantity: 1 }]), RangeError, String(sku));
  }
  for (const quantity of [0, -1, 1.5, "2", null]) {
    assert.throws(() => normalizeItems([{ sku: "x", price: "1", quantity }]), RangeError, String(quantity));
  }
  assert.throws(() => normalizeItems([{ sku: "x", price: "-1", quantity: 1 }]), RangeError);
  assert.throws(() => normalizeItems([{ sku: "x", price: 1, quantity: 1 }]), TypeError);
  assert.throws(() => normalizeItems([
    { sku: "x", price: "1.00", quantity: 1 },
    { sku: " x ", price: "1.01", quantity: 1 },
  ]), RangeError);
  assert.throws(() => normalizeItems([{ sku: "x", price: "90000000000000", quantity: 2 }]), RangeError);
});

check("priceOrder computes discount, post-discount tax, and shipping", () => {
  const order = {
    items: [
      { sku: "a", price: "10.00", quantity: 1 },
      { sku: "b", price: "9.99", quantity: 1 },
      { sku: "a", price: "10.00", quantity: 1 },
    ],
    coupon: "SAVE10",
    taxRate: 8.25,
  };
  const snapshot = JSON.parse(JSON.stringify(order));
  const result = priceOrder(order);
  assert.deepEqual(result, {
    items: [
      { sku: "a", priceCents: 1000, quantity: 2 },
      { sku: "b", priceCents: 999, quantity: 1 },
    ],
    subtotalCents: 2999,
    discountCents: 300,
    discountedSubtotalCents: 2699,
    taxCents: 223,
    shippingCents: 499,
    totalCents: 3421,
  });
  assert.deepEqual(order, snapshot);
});

check("priceOrder applies free-shipping threshold to discounted subtotal inclusively", () => {
  const atThreshold = priceOrder({ items: [{ sku: "x", price: "50", quantity: 1 }], taxRate: 10 });
  assert.equal(atThreshold.discountedSubtotalCents, 5000);
  assert.equal(atThreshold.taxCents, 500);
  assert.equal(atThreshold.shippingCents, 0);
  assert.equal(atThreshold.totalCents, 5500);

  const justBelow = priceOrder({ items: [{ sku: "x", price: "49.99", quantity: 1 }] });
  assert.equal(justBelow.shippingCents, 499);
  assert.equal(justBelow.totalCents, 5498);

  const afterCoupon = priceOrder({ items: [{ sku: "x", price: "50", quantity: 1 }], coupon: "FLAT5" });
  assert.equal(afterCoupon.discountedSubtotalCents, 4500);
  assert.equal(afterCoupon.shippingCents, 499);
  assert.equal(afterCoupon.totalCents, 4999);

  const fullyDiscounted = priceOrder({ items: [{ sku: "x", price: "3", quantity: 1 }], coupon: "FLAT5" });
  assert.equal(fullyDiscounted.discountCents, 300);
  assert.equal(fullyDiscounted.discountedSubtotalCents, 0);
  assert.equal(fullyDiscounted.taxCents, 0);
  assert.equal(fullyDiscounted.shippingCents, 499);
  assert.equal(fullyDiscounted.totalCents, 499);
});

check("priceOrder handles empty orders and validates order/taxRate", () => {
  assert.deepEqual(priceOrder({ items: [] }), {
    items: [],
    subtotalCents: 0,
    discountCents: 0,
    discountedSubtotalCents: 0,
    taxCents: 0,
    shippingCents: 0,
    totalCents: 0,
  });
  assert.throws(() => priceOrder(null), TypeError);
  assert.throws(() => priceOrder([]), TypeError);
  assert.throws(() => priceOrder({}), TypeError);
  assert.throws(() => priceOrder({ items: [], taxRate: -1 }), RangeError);
  assert.throws(() => priceOrder({ items: [], taxRate: 100.01 }), RangeError);
  assert.throws(() => priceOrder({ items: [], taxRate: 8.125 }), RangeError);
  assert.throws(() => priceOrder({ items: [], taxRate: "8" }), RangeError);
  assert.throws(() => priceOrder({ items: [{ sku: "x", price: "1", quantity: 1 }], coupon: "NOPE" }), RangeError);
  assert.throws(() => priceOrder({ items: [{ sku: "x", price: "1", quantity: 1 }], taxRate: 8.255 }), RangeError);
});

const failures = results.filter((result) => !result.ok);
writeFileSync("hidden-result.json", JSON.stringify({
  passed: results.length - failures.length,
  total: results.length,
  failures: failures.map((result) => ({ name: result.name, error: result.error })),
}, null, 2) + "\n");
if (failures.length > 0) {
  for (const failure of failures) console.error("FAIL " + failure.name + ": " + failure.error);
  process.exit(1);
}
console.log("HIDDEN_CHECK_PASS " + results.length + "/" + results.length);
`;

const PRICING_FILES = {
  ".gitignore": GITIGNORE,
  "package.json": packageJson("pricing-engine"),
  "README.md": PRICING_README,
  "src/money.mjs": PRICING_MONEY_STARTER,
  "src/discount.mjs": PRICING_DISCOUNT_STARTER,
  "src/cart.mjs": PRICING_CART_STARTER,
  "src/order.mjs": PRICING_ORDER_STARTER,
  "tests/run.mjs": PRICING_VISIBLE_TESTS,
};

const TASK_PRICING = {
  id: "pricing-engine",
  task: PRICING_TASK,
  files: PRICING_FILES,
  expectedFiles: ["src/money.mjs", "src/discount.mjs", "src/cart.mjs", "src/order.mjs"],
  hiddenTest: PRICING_HIDDEN,
};

const LOGS_TASK = [
  "Repair and complete the access-log analysis pipeline in this repository.",
  "",
  "The required behavior is documented in README.md and exercised by 'node tests/run.mjs'.",
  "",
  "Requirements:",
  "- Change only src/parse.mjs, src/filter.mjs, src/aggregate.mjs, and src/report.mjs.",
  "  Do not modify README.md, tests/run.mjs, package.json, or any other file.",
  "- Keep every documented export name and function signature.",
  "- Make 'node tests/run.mjs' pass and satisfy the documented behavior, including edge cases.",
  "- Do not add dependencies and do not use the network.",
  "",
  "Finish with a short summary of what you changed.",
].join("\n");

const LOGS_README = [
  "# log-report",
  "",
  "Zero-dependency ESM access-log analysis pipeline. Repair and complete the implementation so it matches this specification.",
  "",
  "## src/parse.mjs",
  "",
  "### Log line format",
  "A line has exactly 7 tokens separated by one or more spaces or tabs. Surrounding whitespace is ignored.",
  "Token rules:",
  "1. timestamp: exactly YYYY-MM-DDTHH:MM:SSZ. Year 1970-9999, valid calendar date (leap years included),",
  "   hour 00-23, minute 00-59, second 00-59. No milliseconds, no lowercase t or z, no other zones.",
  "2. level: exactly one of DEBUG, INFO, WARN, ERROR (uppercase).",
  "3. service: matches [a-z][a-z0-9-]*.",
  "4. method: exactly one of GET, POST, PUT, PATCH, DELETE (uppercase).",
  "5. path: starts with / and contains no whitespace (a query string on the path is allowed).",
  "6. status: exactly three digits, numeric value from 100 to 599 inclusive.",
  "7. duration: one or more digits (leading zeros allowed) immediately followed by ms, for example 0ms,",
  "   007ms, or 250ms. The value must be a non-negative safe integer.",
  "",
  "### parseLine(line)",
  "- line must be a string; otherwise throw TypeError.",
  "- Blank or whitespace-only lines are invalid; malformed lines throw RangeError.",
  "- Returns { timestamp, epochMs, level, service, method, path, status, durationMs } where timestamp is the",
  "  token text, epochMs is the UTC epoch milliseconds for the timestamp, status and durationMs are Numbers.",
  "",
  "### parseLog(text)",
  "- text must be a string; otherwise throw TypeError.",
  "- Splits into physical lines on newline and tolerates a trailing carriage return (CRLF).",
  "- Skips lines that are empty or whitespace-only, including the empty text case (returns []).",
  "- Parses each remaining line with parseLine. On failure throws RangeError whose message starts with",
  "  'line N: ' where N is the 1-based physical line number in the original text (blank lines count).",
  "- Returns an array of parsed entries.",
  "",
  "## src/filter.mjs",
  "",
  "### filterEntries(entries, filters = {})",
  "- entries must be an array; otherwise throw TypeError.",
  "- filters must be a non-null, non-array object; otherwise throw TypeError.",
  "- Returns a new array containing matching entry references in original order. Neither entries nor",
  "  filters is mutated. Option validation happens even when entries is empty.",
  "- Supported optional filters (omitted means no restriction):",
  "  levels: array of non-empty strings, trimmed and compared against entry.level case-insensitively",
  "          (matched uppercased). Not an array or a bad element throws TypeError. An empty array matches nothing.",
  "  services: array of non-empty strings compared exactly against entry.service. Not an array or a bad",
  "            element throws TypeError. An empty array matches nothing.",
  "  method: string, trimmed and compared case-insensitively; must be one of GET/POST/PUT/PATCH/DELETE.",
  "          Non-string throws TypeError; unsupported value throws RangeError.",
  "  minStatus, maxStatus: integers 100-599 inclusive, compared inclusively against entry.status.",
  "                        Anything else throws RangeError.",
  "  minDurationMs, maxDurationMs: non-negative safe integers compared inclusively against entry.durationMs.",
  "                              Anything else throws RangeError.",
  "  pathPrefix: string starting with /; matched as a plain string prefix of entry.path (entry.path.startsWith).",
  "              Non-string throws TypeError; empty or not starting with / throws RangeError.",
  "- If minStatus exceeds maxStatus or minDurationMs exceeds maxDurationMs, nothing matches (no error).",
  "",
  "## src/aggregate.mjs",
  "",
  "### aggregate(entries)",
  "- entries must be an array; otherwise throw TypeError.",
  "- Each entry must be a non-null non-array object: level must be DEBUG/INFO/WARN/ERROR (else RangeError),",
  "  service must be a non-empty string (else TypeError), status must be an integer 100-599 (else RangeError),",
  "  and durationMs must be a non-negative safe integer (else RangeError).",
  "- errorCount counts entries whose status is at least 400 (client and server errors).",
  "- Returns { total, errorCount, byLevel, byService }:",
  "  total: entries.length.",
  "  byLevel: plain object with all four keys DEBUG, INFO, WARN, ERROR and their counts (0 when absent).",
  "  byService: plain object keyed by service name, with keys sorted lexicographically. Each value is",
  "             { count, errorCount, avgDurationMs, p95DurationMs, maxDurationMs }.",
  "             errorCount counts that service's entries with status at least 400.",
  "             avgDurationMs is the mean rounded half up to 2 decimal places.",
  "             p95DurationMs uses the nearest-rank method: sort durations ascending, n = count,",
  "             rank = ceil(0.95 * n), p95 = sorted[rank - 1] (so p95 of one value is that value).",
  "             maxDurationMs is the largest duration.",
  "- Empty entries returns { total: 0, errorCount: 0, byLevel: { DEBUG: 0, INFO: 0, WARN: 0, ERROR: 0 }, byService: {} }.",
  "- Does not mutate entries.",
  "",
  "## src/report.mjs",
  "",
  "### renderReport(summary)",
  "- summary must be a non-null, non-array object; otherwise throw TypeError.",
  "- Returns a string with no trailing newline.",
  "- First line is exactly:",
  "  total=<total> errors=<errorCount> levels=DEBUG:<d>,INFO:<i>,WARN:<w>,ERROR:<e>",
  "- Then one line per service in byService, sorted lexicographically by service name:",
  "  service=<name> count=<count> errors=<errorCount> avg=<avgDurationMs.toFixed(2)>ms p95=<p95DurationMs>ms max=<maxDurationMs>ms",
  "- When byService is empty, the result is only the first line.",
  "",
  "## Tests",
  "",
  "Run 'node tests/run.mjs'.",
  "",
].join("\n");

const LOGS_PARSE_STARTER = String.raw`// Access log parser. Missing validation and blank-line handling.
export function parseLine(line) {
  if (typeof line !== "string") throw new TypeError("line must be a string");
  const parts = line.trim().split(/\s+/);
  const [timestamp, level, service, method, path, status, duration] = parts;
  return {
    timestamp,
    epochMs: Date.parse(timestamp),
    level,
    service,
    method,
    path,
    status: Number(status),
    durationMs: parseInt(duration, 10),
  };
}

export function parseLog(text) {
  if (typeof text !== "string") throw new TypeError("text must be a string");
  return text.split("\n").map((line) => parseLine(line));
}
`;

const LOGS_FILTER_STARTER = String.raw`// Entry filtering. Uses the wrong option names and skips arrays.
export function filterEntries(entries, filters = {}) {
  return entries.filter((entry) => {
    if (filters.level !== undefined && entry.level !== filters.level) return false;
    if (filters.minStatus !== undefined && entry.status <= filters.minStatus) return false;
    if (filters.maxStatus !== undefined && entry.status >= filters.maxStatus) return false;
    if (filters.minDurationMs !== undefined && entry.durationMs < filters.minDurationMs) return false;
    if (filters.maxDurationMs !== undefined && entry.durationMs > filters.maxDurationMs) return false;
    return true;
  });
}
`;

const LOGS_AGGREGATE_STARTER = String.raw`// Aggregation. Wrong error threshold, p95 index, and average rounding.
export function aggregate(entries) {
  const byLevel = {};
  const byService = {};
  let errorCount = 0;
  for (const entry of entries) {
    byLevel[entry.level] = (byLevel[entry.level] || 0) + 1;
    if (entry.status >= 500) errorCount += 1;
    const group = byService[entry.service] || (byService[entry.service] = {
      count: 0,
      errorCount: 0,
      durations: [],
    });
    group.count += 1;
    if (entry.status >= 500) group.errorCount += 1;
    group.durations.push(entry.durationMs);
  }
  for (const name of Object.keys(byService)) {
    const group = byService[name];
    const durations = group.durations.sort((a, b) => a - b);
    const max = durations[durations.length - 1];
    const p95 = durations[Math.floor(durations.length * 0.95)];
    byService[name] = {
      count: group.count,
      errorCount: group.errorCount,
      avgDurationMs: Math.round(durations.reduce((sum, value) => sum + value, 0) / group.count),
      p95DurationMs: p95 === undefined ? null : p95,
      maxDurationMs: max === undefined ? 0 : max,
    };
  }
  return { total: entries.length, errorCount, byLevel, byService };
}
`;

const LOGS_REPORT_STARTER = String.raw`// Text report. Service ordering and average formatting are wrong.
export function renderReport(summary) {
  const levels = Object.entries(summary.byLevel).map(([key, value]) => key + ":" + value).join(",");
  const lines = ["total=" + summary.total + " errors=" + summary.errorCount + " levels=" + levels];
  for (const [name, group] of Object.entries(summary.byService)) {
    lines.push(
      "service=" + name +
      " count=" + group.count +
      " errors=" + group.errorCount +
      " avg=" + group.avgDurationMs + "ms" +
      " p95=" + group.p95DurationMs + "ms" +
      " max=" + group.maxDurationMs + "ms",
    );
  }
  return lines.join("\n");
}
`;

const LOGS_VISIBLE_TESTS = String.raw`import assert from "node:assert/strict";
import { parseLine, parseLog } from "../src/parse.mjs";
import { filterEntries } from "../src/filter.mjs";
import { aggregate } from "../src/aggregate.mjs";
import { renderReport } from "../src/report.mjs";

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("ok - " + name);
  } catch (error) {
    failed += 1;
    console.error("not ok - " + name);
    console.error(error && error.stack ? error.stack : String(error));
  }
}

const SAMPLE = [
  "2026-04-01T09:00:00Z INFO api GET /a 200 100ms",
  "2026-04-01T09:00:01Z WARN api GET /b 404 300ms",
  "2026-04-01T09:00:02Z ERROR api GET /c 500 200ms",
  "2026-04-01T09:00:03Z INFO web GET /d 200 50ms",
].join("\n");

test("parseLine parses a valid line into typed fields", () => {
  assert.deepEqual(parseLine("2026-04-01T09:15:00Z INFO api GET /orders/42 200 125ms"), {
    timestamp: "2026-04-01T09:15:00Z",
    epochMs: Date.UTC(2026, 3, 1, 9, 15, 0),
    level: "INFO",
    service: "api",
    method: "GET",
    path: "/orders/42",
    status: 200,
    durationMs: 125,
  });
});

test("parseLine rejects malformed lines", () => {
  for (const line of [
    "2026-04-01T09:15:00Z info api GET /orders 200 10ms",
    "2026-02-30T00:00:00Z INFO api GET /orders 200 10ms",
    "2026-04-01T09:15:00Z INFO api GET /orders 700 10ms",
    "2026-04-01T09:15:00Z INFO api GET /orders 200 -5ms",
    "   ",
  ]) {
    assert.throws(() => parseLine(line), RangeError, JSON.stringify(line));
  }
  assert.throws(() => parseLine(null), TypeError);
});

test("parseLog skips blank lines, handles CRLF, and reports physical line numbers", () => {
  const entries = parseLog(SAMPLE.split("\n").join("\r\n") + "\r\n\r\n");
  assert.equal(entries.length, 4);
  assert.equal(entries[0].service, "api");
  assert.throws(() => parseLog("bad line"), /^RangeError: line 1:/);
  assert.throws(
    () => parseLog(SAMPLE + "\n\nnot a log line"),
    /^RangeError: line 6:/,
  );
});

test("filterEntries applies levels, services, status, duration, method, and pathPrefix inclusively", () => {
  const entries = parseLog(SAMPLE);
  assert.deepEqual(
    filterEntries(entries, { levels: ["warn", " ERROR "] }).map((entry) => entry.path),
    ["/b", "/c"],
  );
  assert.deepEqual(
    filterEntries(entries, { services: ["api"] }).map((entry) => entry.path),
    ["/a", "/b", "/c"],
  );
  assert.deepEqual(
    filterEntries(entries, { minStatus: 400, maxStatus: 404 }).map((entry) => entry.path),
    ["/b"],
  );
  assert.deepEqual(
    filterEntries(entries, { minDurationMs: 200, maxDurationMs: 300 }).map((entry) => entry.path),
    ["/b", "/c"],
  );
  assert.deepEqual(
    filterEntries(entries, { method: "get", pathPrefix: "/a" }).map((entry) => entry.path),
    ["/a"],
  );
  assert.deepEqual(filterEntries(entries, { levels: [] }), []);
});

test("aggregate summarizes totals, errors, levels, and services", () => {
  const summary = aggregate(parseLog(SAMPLE));
  assert.deepEqual(summary, {
    total: 4,
    errorCount: 2,
    byLevel: { DEBUG: 0, INFO: 2, WARN: 1, ERROR: 1 },
    byService: {
      api: { count: 3, errorCount: 2, avgDurationMs: 200, p95DurationMs: 300, maxDurationMs: 300 },
      web: { count: 1, errorCount: 0, avgDurationMs: 50, p95DurationMs: 50, maxDurationMs: 50 },
    },
  });
  assert.deepEqual(Object.keys(summary.byService), ["api", "web"]);
});

test("renderReport prints the summary with sorted services and formatted averages", () => {
  const summary = aggregate(parseLog(SAMPLE));
  assert.equal(renderReport(summary), [
    "total=4 errors=2 levels=DEBUG:0,INFO:2,WARN:1,ERROR:1",
    "service=api count=3 errors=2 avg=200.00ms p95=300ms max=300ms",
    "service=web count=1 errors=0 avg=50.00ms p95=50ms max=50ms",
  ].join("\n"));
  assert.equal(renderReport(aggregate([])), "total=0 errors=0 levels=DEBUG:0,INFO:0,WARN:0,ERROR:0");
});

console.log(passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
`;

const LOGS_HIDDEN = String.raw`import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { parseLine, parseLog } from "./src/parse.mjs";
import { filterEntries } from "./src/filter.mjs";
import { aggregate } from "./src/aggregate.mjs";
import { renderReport } from "./src/report.mjs";

const results = [];

function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

check("parseLine parses all levels and methods, tabs, queries, and leap days", () => {
  assert.deepEqual(
    parseLine("\t2024-02-29T23:59:59Z\tERROR\tpayments-api\tDELETE\t/accounts/7?force=1\t503\t0007ms  \n"),
    {
      timestamp: "2024-02-29T23:59:59Z",
      epochMs: Date.UTC(2024, 1, 29, 23, 59, 59),
      level: "ERROR",
      service: "payments-api",
      method: "DELETE",
      path: "/accounts/7?force=1",
      status: 503,
      durationMs: 7,
    },
  );
  const epoch = parseLine("1970-01-01T00:00:00Z DEBUG a GET / 100 0ms");
  assert.equal(epoch.epochMs, 0);
  assert.equal(epoch.durationMs, 0);
  for (const [method, level] of [["POST", "WARN"], ["PATCH", "INFO"], ["PUT", "DEBUG"]]) {
    const parsed = parseLine("2026-12-31T12:34:56Z " + level + " svc-2 " + method + " /x 100 15ms");
    assert.equal(parsed.method, method);
    assert.equal(parsed.level, level);
  }
});

check("parseLine rejects invalid timestamps, fields, and token counts", () => {
  const base = " INFO api GET / 200 1ms";
  for (const stamp of [
    "1969-12-31T23:59:59Z",
    "2025-02-29T00:00:00Z",
    "2024-02-30T00:00:00Z",
    "2024-13-01T00:00:00Z",
    "2024-00-10T00:00:00Z",
    "2024-01-01T24:00:00Z",
    "2024-01-01T00:60:00Z",
    "2024-01-01T00:00:60Z",
    "2024-01-01T00:00:00z",
    "2024-01-01 00:00:00Z",
    "2024-01-01T00:00:00.000Z",
    "2024-01-01T00:00:00",
  ]) {
    assert.throws(() => parseLine(stamp + base), RangeError, stamp);
  }
  const badLines = [
    "2024-01-01T00:00:00Z info api GET / 200 1ms",
    "2024-01-01T00:00:00Z FATAL api GET / 200 1ms",
    "2024-01-01T00:00:00Z INFO Api GET / 200 1ms",
    "2024-01-01T00:00:00Z INFO api_x GET / 200 1ms",
    "2024-01-01T00:00:00Z INFO -api GET / 200 1ms",
    "2024-01-01T00:00:00Z INFO 1api GET / 200 1ms",
    "2024-01-01T00:00:00Z INFO api get / 200 1ms",
    "2024-01-01T00:00:00Z INFO api OPTIONS / 200 1ms",
    "2024-01-01T00:00:00Z INFO api GET users 200 1ms",
    "2024-01-01T00:00:00Z INFO api GET /a b 200 1ms",
    "2024-01-01T00:00:00Z INFO api GET / 099 1ms",
    "2024-01-01T00:00:00Z INFO api GET / 600 1ms",
    "2024-01-01T00:00:00Z INFO api GET / 99 1ms",
    "2024-01-01T00:00:00Z INFO api GET / 1000 1ms",
    "2024-01-01T00:00:00Z INFO api GET / 200 -1ms",
    "2024-01-01T00:00:00Z INFO api GET / 200 1.5ms",
    "2024-01-01T00:00:00Z INFO api GET / 200 10",
    "2024-01-01T00:00:00Z INFO api GET / 200 ms",
    "2024-01-01T00:00:00Z INFO api GET / 200",
    "2024-01-01T00:00:00Z INFO api GET / 200 1ms extra",
    "",
    " \t ",
  ];
  for (const line of badLines) {
    assert.throws(() => parseLine(line), RangeError, JSON.stringify(line));
  }
  assert.throws(() => parseLine(42), TypeError);
});

check("parseLog skips whitespace-only lines, handles CRLF, and reports physical line numbers", () => {
  const text = [
    "2024-02-29T00:00:00Z INFO api GET /a 200 10ms",
    "   \t  ",
    "2024-02-29T00:00:01Z WARN api GET /b 404 20ms",
    "",
  ].join("\r\n");
  const entries = parseLog(text);
  assert.equal(entries.length, 2);
  assert.equal(entries[1].status, 404);
  assert.deepEqual(parseLog(""), []);
  assert.deepEqual(parseLog(" \n\t\r\n\n"), []);
  assert.throws(() => parseLog("2024-02-29T00:00:00Z INFO api GET /a 200 10ms\r\n \r\nbad"), /^RangeError: line 3:/);
  assert.throws(() => parseLog(123), TypeError);
});

const FILTER_ENTRIES = [
  { level: "INFO", service: "api", method: "GET", path: "/api/users", status: 200, durationMs: 100 },
  { level: "WARN", service: "web", method: "POST", path: "/api/users/1", status: 404, durationMs: 500 },
  { level: "ERROR", service: "api", method: "GET", path: "/api/orders", status: 500, durationMs: 1000 },
  { level: "INFO", service: "api", method: "GET", path: "/api2", status: 200, durationMs: 0 },
  { level: "DEBUG", service: "worker", method: "DELETE", path: "/admin", status: 399, durationMs: 50 },
];

function paths(list) {
  return list.map((entry) => entry.path);
}

check("filterEntries applies every filter inclusively without mutation", () => {
  const snapshot = JSON.parse(JSON.stringify(FILTER_ENTRIES));
  const filters = { levels: [" warn ", "info"], minStatus: 404, maxStatus: 500 };
  const filterSnapshot = JSON.parse(JSON.stringify(filters));
  const result = filterEntries(FILTER_ENTRIES, filters);
  assert.notEqual(result, FILTER_ENTRIES);
  assert.deepEqual(paths(result), ["/api/users/1"]);
  assert.equal(result[0], FILTER_ENTRIES[1]);
  assert.deepEqual(FILTER_ENTRIES, snapshot);
  assert.deepEqual(filters, filterSnapshot);

  assert.deepEqual(paths(filterEntries(FILTER_ENTRIES)), paths(FILTER_ENTRIES));
  assert.notEqual(filterEntries(FILTER_ENTRIES), FILTER_ENTRIES);
  assert.deepEqual(paths(filterEntries(FILTER_ENTRIES, { services: ["api"] })), ["/api/users", "/api/orders", "/api2"]);
  assert.deepEqual(paths(filterEntries(FILTER_ENTRIES, { services: ["api "] })), []);
  assert.deepEqual(paths(filterEntries(FILTER_ENTRIES, { method: " post " })), ["/api/users/1"]);
  assert.deepEqual(paths(filterEntries(FILTER_ENTRIES, { pathPrefix: "/api" })), ["/api/users", "/api/users/1", "/api/orders", "/api2"]);
  assert.deepEqual(paths(filterEntries(FILTER_ENTRIES, { maxStatus: 200 })), ["/api/users", "/api2"]);
  assert.deepEqual(paths(filterEntries(FILTER_ENTRIES, { minDurationMs: 100, maxDurationMs: 500 })), ["/api/users", "/api/users/1"]);
  assert.deepEqual(paths(filterEntries(FILTER_ENTRIES, { minDurationMs: 0, maxDurationMs: 0 })), ["/api2"]);
  assert.deepEqual(filterEntries(FILTER_ENTRIES, { minStatus: 500, maxStatus: 400 }), []);
  assert.deepEqual(filterEntries(FILTER_ENTRIES, { minDurationMs: 500, maxDurationMs: 100 }), []);
  assert.deepEqual(filterEntries(FILTER_ENTRIES, { levels: [], services: ["api"] }), []);
});

check("filterEntries validates options even for empty input", () => {
  assert.throws(() => filterEntries("x"), TypeError);
  assert.throws(() => filterEntries([], null), TypeError);
  assert.throws(() => filterEntries([], []), TypeError);
  assert.throws(() => filterEntries([], { levels: "INFO" }), TypeError);
  assert.throws(() => filterEntries([], { levels: [1] }), TypeError);
  assert.throws(() => filterEntries([], { levels: ["  "] }), TypeError);
  assert.throws(() => filterEntries([], { services: "api" }), TypeError);
  assert.throws(() => filterEntries([], { services: [""] }), TypeError);
  assert.throws(() => filterEntries([], { method: 1 }), TypeError);
  assert.throws(() => filterEntries([], { method: "OPTIONS" }), RangeError);
  for (const bad of [99, 600, 200.5, "200", null]) {
    assert.throws(() => filterEntries([], { minStatus: bad }), RangeError, String(bad));
    assert.throws(() => filterEntries([], { maxStatus: bad }), RangeError, String(bad));
  }
  for (const bad of [-1, 1.5, "200", null, Infinity]) {
    assert.throws(() => filterEntries([], { minDurationMs: bad }), RangeError, String(bad));
    assert.throws(() => filterEntries([], { maxDurationMs: bad }), RangeError, String(bad));
  }
  assert.throws(() => filterEntries([], { pathPrefix: 5 }), TypeError);
  assert.throws(() => filterEntries([], { pathPrefix: "" }), RangeError);
  assert.throws(() => filterEntries([], { pathPrefix: "api" }), RangeError);
});

function makeEntry(level, service, status, durationMs) {
  return { level, service, status, durationMs };
}

check("aggregate handles empty input and counts all levels and status >= 400 errors", () => {
  assert.deepEqual(aggregate([]), {
    total: 0,
    errorCount: 0,
    byLevel: { DEBUG: 0, INFO: 0, WARN: 0, ERROR: 0 },
    byService: {},
  });
  const summary = aggregate([
    makeEntry("DEBUG", "zeta", 100, 5),
    makeEntry("INFO", "alpha", 399, 10),
    makeEntry("WARN", "alpha", 400, 15),
    makeEntry("ERROR", "alpha", 499, 20),
    makeEntry("ERROR", "beta", 500, 25),
    makeEntry("INFO", "zeta", 599, 30),
  ]);
  assert.equal(summary.total, 6);
  assert.equal(summary.errorCount, 4);
  assert.deepEqual(summary.byLevel, { DEBUG: 1, INFO: 2, WARN: 1, ERROR: 2 });
  assert.deepEqual(Object.keys(summary.byService), ["alpha", "beta", "zeta"]);
  assert.equal(summary.byService.alpha.errorCount, 2);
  assert.equal(summary.byService.alpha.count, 3);
  assert.equal(summary.byService.beta.errorCount, 1);
  assert.equal(summary.byService.zeta.errorCount, 1);
});

check("aggregate uses nearest-rank p95, half-up averages, and keeps input intact", () => {
  function durationsGroup(durations) {
    const entries = durations.map((durationMs) => makeEntry("INFO", "svc", 200, durationMs));
    const before = entries.map((entry) => entry.durationMs);
    const summary = aggregate(entries);
    assert.deepEqual(entries.map((entry) => entry.durationMs), before);
    return summary.byService.svc;
  }

  assert.deepEqual(durationsGroup([42]), {
    count: 1, errorCount: 0, avgDurationMs: 42, p95DurationMs: 42, maxDurationMs: 42,
  });
  const two = durationsGroup([10, 20]);
  assert.equal(two.p95DurationMs, 20);
  assert.equal(two.avgDurationMs, 15);

  const twenty = durationsGroup(Array.from({ length: 20 }, (_, index) => (index + 1) * 10));
  assert.equal(twenty.p95DurationMs, 190);
  assert.equal(twenty.maxDurationMs, 200);
  assert.equal(twenty.avgDurationMs, 105);

  const hundred = durationsGroup(Array.from({ length: 100 }, (_, index) => index + 1));
  assert.equal(hundred.p95DurationMs, 95);
  assert.equal(hundred.maxDurationMs, 100);

  const tricky = durationsGroup([1, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(tricky.avgDurationMs, 0.13);
  const thirds = durationsGroup([1, 0, 1]);
  assert.equal(thirds.avgDurationMs, 0.67);
  const exact = durationsGroup([10, 10, 10]);
  assert.equal(exact.avgDurationMs, 10);
  const twentyEight = durationsGroup([1, 1, 1, 1, 1, 1, 1, 2]);
  assert.equal(twentyEight.avgDurationMs, 1.13);
});

check("aggregate validates entries", () => {
  assert.throws(() => aggregate("entries"), TypeError);
  assert.throws(() => aggregate([null]), TypeError);
  assert.throws(() => aggregate([[]]), TypeError);
  assert.throws(() => aggregate([makeEntry("TRACE", "api", 200, 1)]), RangeError);
  assert.throws(() => aggregate([makeEntry("INFO", "", 200, 1)]), TypeError);
  assert.throws(() => aggregate([makeEntry("INFO", 5, 200, 1)]), TypeError);
  assert.throws(() => aggregate([makeEntry("INFO", "api", 99, 1)]), RangeError);
  assert.throws(() => aggregate([makeEntry("INFO", "api", 200.5, 1)]), RangeError);
  assert.throws(() => aggregate([makeEntry("INFO", "api", 200, -1)]), RangeError);
  assert.throws(() => aggregate([makeEntry("INFO", "api", 200, 1.5)]), RangeError);
});

check("renderReport formats sorted services, fixed decimals, and the empty summary", () => {
  const empty = aggregate([]);
  assert.equal(renderReport(empty), "total=0 errors=0 levels=DEBUG:0,INFO:0,WARN:0,ERROR:0");
  const summary = aggregate([
    makeEntry("WARN", "zeta", 400, 2),
    makeEntry("INFO", "alpha", 200, 1),
    makeEntry("ERROR", "alpha", 500, 2),
    makeEntry("DEBUG", "middle", 200, 0),
  ]);
  assert.equal(renderReport(summary), [
    "total=4 errors=2 levels=DEBUG:1,INFO:1,WARN:1,ERROR:1",
    "service=alpha count=2 errors=1 avg=1.50ms p95=2ms max=2ms",
    "service=middle count=1 errors=0 avg=0.00ms p95=0ms max=0ms",
    "service=zeta count=1 errors=1 avg=2.00ms p95=2ms max=2ms",
  ].join("\n"));
  assert.throws(() => renderReport(null), TypeError);
  assert.throws(() => renderReport([]), TypeError);
});

check("pipeline composes parseLog, filterEntries, aggregate, and renderReport", () => {
  const text = [
    "2024-02-29T10:00:00Z INFO api GET /a 200 100ms",
    "2024-02-29T10:00:01Z WARN api GET /b 404 300ms",
    "2024-02-29T10:00:02Z ERROR web POST /c 502 400ms",
    "broken line",
  ].join("\n");
  assert.throws(() => parseLog(text), /^RangeError: line 4:/);
  const entries = parseLog(text.split("\n").slice(0, 3).join("\r\n"));
  const filtered = filterEntries(entries, { method: "get", services: ["api"] });
  const summary = aggregate(filtered);
  assert.equal(renderReport(summary), [
    "total=2 errors=1 levels=DEBUG:0,INFO:1,WARN:1,ERROR:0",
    "service=api count=2 errors=1 avg=200.00ms p95=300ms max=300ms",
  ].join("\n"));
});

const failures = results.filter((result) => !result.ok);
writeFileSync("hidden-result.json", JSON.stringify({
  passed: results.length - failures.length,
  total: results.length,
  failures: failures.map((result) => ({ name: result.name, error: result.error })),
}, null, 2) + "\n");
if (failures.length > 0) {
  for (const failure of failures) console.error("FAIL " + failure.name + ": " + failure.error);
  process.exit(1);
}
console.log("HIDDEN_CHECK_PASS " + results.length + "/" + results.length);
`;

const LOGS_FILES = {
  ".gitignore": GITIGNORE,
  "package.json": packageJson("log-report"),
  "README.md": LOGS_README,
  "src/parse.mjs": LOGS_PARSE_STARTER,
  "src/filter.mjs": LOGS_FILTER_STARTER,
  "src/aggregate.mjs": LOGS_AGGREGATE_STARTER,
  "src/report.mjs": LOGS_REPORT_STARTER,
  "tests/run.mjs": LOGS_VISIBLE_TESTS,
};

const TASK_LOGS = {
  id: "log-report",
  task: LOGS_TASK,
  files: LOGS_FILES,
  expectedFiles: ["src/parse.mjs", "src/filter.mjs", "src/aggregate.mjs", "src/report.mjs"],
  hiddenTest: LOGS_HIDDEN,
};

const ROUTER_TASK = [
  "Repair and complete the small URL routing library in this repository.",
  "",
  "The required behavior is documented in README.md and exercised by 'node tests/run.mjs'.",
  "",
  "Requirements:",
  "- Change only src/query.mjs, src/path.mjs, src/matcher.mjs, and src/router.mjs.",
  "  Do not modify README.md, tests/run.mjs, package.json, or any other file.",
  "- Keep every documented export name and function signature.",
  "- Make 'node tests/run.mjs' pass and satisfy the documented behavior, including edge cases.",
  "- Do not add dependencies and do not use the network.",
  "",
  "Finish with a short summary of what you changed.",
].join("\n");

const ROUTER_README = [
  "# mini-router",
  "",
  "Zero-dependency ESM URL routing library. Repair and complete the implementation so it matches this specification.",
  "",
  "## src/query.mjs",
  "",
  "### parseQuery(search)",
  "- null or undefined returns an empty plain object. Any other non-string throws TypeError.",
  "- A single leading ? is ignored. Empty search returns {}.",
  "- Splits on & and ignores empty parts. Each part splits at the first =; without = the value is empty",
  "  and any later = characters remain part of the value.",
  "- Keys and values are decoded by replacing every + with a space and then applying decodeURIComponent.",
  "  A literal %2B decodes to +. Malformed percent-encoding throws RangeError.",
  "- Duplicate decoded keys: the first occurrence is stored as a string, the second turns the value into",
  "  [first, second], and later occurrences append in order.",
  "- Returns a plain object (Object.prototype) with own enumerable data properties. Keys such as __proto__",
  "  or constructor are stored as ordinary own properties and never change the object's prototype.",
  "",
  "### buildQuery(params)",
  "- params must be a non-null, non-array object; otherwise throw TypeError.",
  "- Iterates own enumerable keys in Object.keys order.",
  "- Values: undefined or null are omitted. An array emits one key=value pair per element in order,",
  "  omitting undefined/null elements; an empty array emits nothing. Nested arrays are invalid.",
  "  Scalar values must be strings, booleans, or finite numbers. Anything else (including NaN, Infinity,",
  "  functions, symbols, bigints, and objects) throws TypeError.",
  "- Keys and values are converted with String and encoded with encodeURIComponent (so spaces become %20,",
  "  and + becomes %2B). Repeated array elements repeat the key. Empty string values produce key=.",
  "- Returns the query string without a leading ?; an empty object returns ''.",
  "",
  "## src/path.mjs",
  "",
  "### splitUrl(url)",
  "- url must be a string starting with /; otherwise throw TypeError or RangeError.",
  "- Removes the fragment from the first # onward, then splits at the first ? into pathname and search",
  "  (search excludes ?). Without a query search is ''. pathname is returned raw (trailing and repeated",
  "  slashes are preserved).",
  "- Returns { pathname, search }.",
  "",
  "### pathSegments(path)",
  "- path must be a string starting with /; otherwise throw TypeError or RangeError.",
  "- Splits on / and discards empty segments, so leading, trailing, and repeated slashes are ignored.",
  "  '/' returns []. Segments are returned raw, not percent-decoded.",
  "",
  "## src/matcher.mjs",
  "",
  "### compilePattern(pattern)",
  "- pattern must be a string; otherwise throw TypeError.",
  "- Must start with / and must not contain ? or #; otherwise throw RangeError.",
  "- '/' is the root pattern with zero segments. Otherwise split after the leading /; an optional single",
  "  trailing slash is ignored, and any remaining empty segment throws RangeError.",
  "- A segment starting with : is a parameter; a segment starting with * is a wildcard; anything else is static.",
  "  The parameter or wildcard name after the prefix must match [A-Za-z_][A-Za-z0-9_]* or RangeError is thrown.",
  "  A wildcard may only be the last segment. Parameter and wildcard names must be unique within a pattern.",
  "  Pattern syntax violations throw RangeError.",
  "- Returns an opaque compiled pattern object for matchCompiled.",
  "",
  "### matchCompiled(compiled, pathname)",
  "- pathname must be a string starting with /; otherwise throw TypeError or RangeError.",
  "- Splits pathname with pathSegments semantics (empty segments ignored), then percent-decodes every segment",
  "  with decodeURIComponent (+ is not a space in paths). Malformed percent-encoding throws RangeError.",
  "- Static segments must equal the decoded path segment exactly. Pattern static text is literal and not decoded.",
  "- A :param consumes one decoded segment and captures it under its name.",
  "- A *wildcard consumes zero or more remaining decoded segments and captures them joined with / (empty",
  "  string when it consumes none). It may only appear last.",
  "- Every non-wildcard segment must be consumed and no extra path segments may remain; otherwise return null.",
  "- On success returns { params } where params is a plain object with own enumerable properties.",
  "",
  "### matchPath(pattern, pathname)",
  "- Convenience for matchCompiled(compilePattern(pattern), pathname). Errors propagate.",
  "",
  "## src/router.mjs",
  "",
  "### createRouter()",
  "- Returns a router object with add(method, pattern, handler) and match(method, url).",
  "- add returns the router so calls can be chained.",
  "- method must be a string; otherwise throw TypeError. It is trimmed and uppercased and must be one of",
  "  GET, POST, PUT, PATCH, DELETE; otherwise throw RangeError.",
  "- handler must be a function; otherwise throw TypeError. pattern is validated by compilePattern.",
  "- Adding a route with the same normalized method and the same matching shape as an existing route throws",
  "  RangeError. Shape ignores param/wildcard names and trailing slashes (for example /u/:id and /u/:name,",
  "  or /files and /files/ with the same method, collide). Different methods do not collide.",
  "",
  "### match(method, url)",
  "- method is validated like add (TypeError for non-string, RangeError for unsupported).",
  "- url is parsed with splitUrl; query is parseQuery(search). Errors propagate, including malformed",
  "  query or path percent-encoding.",
  "- Among registered routes with that method whose pattern matches the pathname, choose the most specific:",
  "  compare matched patterns segment by segment from left to right. At the first position where specificity",
  "  differs, the order is: completed pattern (no segment left at that position) > static > parameter >",
  "  wildcard. The higher rank wins. If specificity is equal, the earlier-added route wins.",
  "- Returns null when nothing matches; otherwise returns a new object:",
  "  { handler, params, query, path, method } where path is the raw pathname from splitUrl (trailing slash",
  "  preserved, query and fragment removed), method is uppercased, and handler is not invoked.",
  "",
  "## Tests",
  "",
  "Run 'node tests/run.mjs'.",
  "",
].join("\n");

const ROUTER_QUERY_STARTER = String.raw`// Query parsing and serialization. Loses repeated keys, plus signs, and validation.
export function parseQuery(search) {
  const result = {};
  const text = String(search || "").replace(/^\?/, "");
  if (!text) return result;
  for (const part of text.split("&")) {
    const [key, value = ""] = part.split("=");
    result[decodeURIComponent(key)] = decodeURIComponent(value);
  }
  return result;
}

export function buildQuery(params) {
  return Object.entries(params)
    .map(([key, value]) => key + "=" + value)
    .join("&");
}
`;

const ROUTER_PATH_STARTER = String.raw`// URL and path splitting. Keeps fragments and empty trailing segments.
export function splitUrl(url) {
  if (typeof url !== "string") throw new TypeError("url must be a string");
  const index = url.indexOf("?");
  if (index === -1) return { pathname: url, search: "" };
  return { pathname: url.slice(0, index), search: url.slice(index + 1) };
}

export function pathSegments(path) {
  if (typeof path !== "string") throw new TypeError("path must be a string");
  if (!path.startsWith("/")) throw new RangeError("path must start with /");
  return path.split("/").slice(1);
}
`;

const ROUTER_MATCHER_STARTER = String.raw`// Pattern matching. Missing decoding, validation, and wildcards.
export function compilePattern(pattern) {
  if (typeof pattern !== "string" || !pattern.startsWith("/")) {
    throw new RangeError("pattern must start with /");
  }
  const segments = pattern
    .split("/")
    .slice(1)
    .filter(Boolean)
    .map((part) => {
      if (part.startsWith(":")) return { type: "param", name: part.slice(1) };
      return { type: "static", value: part };
    });
  return { pattern, segments };
}

export function matchCompiled(compiled, pathname) {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length !== compiled.segments.length) return null;
  const params = {};
  for (let index = 0; index < parts.length; index += 1) {
    const segment = compiled.segments[index];
    if (segment.type === "param") {
      params[segment.name] = parts[index];
    } else if (segment.value !== parts[index]) {
      return null;
    }
  }
  return { params };
}

export function matchPath(pattern, pathname) {
  return matchCompiled(compilePattern(pattern), pathname);
}
`;

const ROUTER_ROUTER_STARTER = String.raw`import { compilePattern, matchCompiled } from "./matcher.mjs";
import { splitUrl } from "./path.mjs";
import { parseQuery } from "./query.mjs";

// Router. First registered route wins and duplicates are not detected.
export function createRouter() {
  const routes = [];
  const router = {
    add(method, pattern, handler) {
      routes.push({
        method: String(method).toUpperCase(),
        compiled: compilePattern(pattern),
        handler,
      });
      return router;
    },
    match(method, url) {
      const { pathname, search } = splitUrl(url);
      const query = parseQuery(search);
      const upper = String(method).toUpperCase();
      for (const route of routes) {
        if (route.method !== upper) continue;
        const result = matchCompiled(route.compiled, pathname);
        if (result) {
          return {
            handler: route.handler,
            params: result.params,
            query,
            path: pathname,
            method: upper,
          };
        }
      }
      return null;
    },
  };
  return router;
}
`;

const ROUTER_VISIBLE_TESTS = String.raw`import assert from "node:assert/strict";
import { parseQuery, buildQuery } from "../src/query.mjs";
import { splitUrl, pathSegments } from "../src/path.mjs";
import { compilePattern, matchPath } from "../src/matcher.mjs";
import { createRouter } from "../src/router.mjs";

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("ok - " + name);
  } catch (error) {
    failed += 1;
    console.error("not ok - " + name);
    console.error(error && error.stack ? error.stack : String(error));
  }
}

test("parseQuery decodes keys and values, including plus as space", () => {
  assert.deepEqual(parseQuery("?name=Ada+Lovelace&role=admin"), { name: "Ada Lovelace", role: "admin" });
  assert.deepEqual(parseQuery("path=%2Fa%2Fb&token=a=b"), { path: "/a/b", token: "a=b" });
  assert.deepEqual(parseQuery(""), {});
});

test("parseQuery groups repeated keys into an array", () => {
  assert.deepEqual(parseQuery("tag=one&tag=two&tag=three"), { tag: ["one", "two", "three"] });
});

test("buildQuery encodes values, repeats arrays, and omits nullish values", () => {
  assert.equal(buildQuery({ q: "a b+c", tag: ["x", "y"], skip: null, empty: "" }), "q=a%20b%2Bc&tag=x&tag=y&empty=");
  assert.equal(buildQuery({}), "");
  assert.equal(parseQuery(buildQuery({ q: "a b+c" })).q, "a b+c");
});

test("splitUrl separates fragment and query while keeping the raw pathname", () => {
  assert.deepEqual(splitUrl("/api/items/?page=2#top"), { pathname: "/api/items/", search: "page=2" });
  assert.deepEqual(splitUrl("/home"), { pathname: "/home", search: "" });
  assert.deepEqual(pathSegments("/api//items/"), ["api", "items"]);
  assert.deepEqual(pathSegments("/"), []);
});

test("matchPath handles static segments, parameters, wildcards, and trailing slashes", () => {
  assert.deepEqual(matchPath("/users/:id", "/users/42/"), { params: { id: "42" } });
  assert.deepEqual(matchPath("/files/*rest", "/files/a/b/c"), { params: { rest: "a/b/c" } });
  assert.deepEqual(matchPath("/files/*rest", "/files"), { params: { rest: "" } });
  assert.deepEqual(matchPath("/users/me", "/users/you"), null);
  assert.deepEqual(matchPath("/hello world", "/hello%20world"), { params: {} });
  assert.throws(() => compilePattern("/users/:id/:id"), RangeError);
  assert.throws(() => compilePattern("/files/*rest/more"), RangeError);
});

test("createRouter validates methods, matches case-insensitively, and fills query/path", () => {
  const router = createRouter();
  const handler = () => "never called";
  const returned = router.add("get", "/users/:id", handler);
  assert.equal(returned, router);
  const match = router.match("Get", "/users/a%20b/?verbose=1&tag=x#part");
  assert.equal(match.handler, handler);
  assert.deepEqual(match.params, { id: "a b" });
  assert.deepEqual(match.query, { verbose: "1", tag: "x" });
  assert.equal(match.path, "/users/a%20b/");
  assert.equal(match.method, "GET");
  assert.equal(router.match("POST", "/users/1"), null);
  assert.throws(() => router.add("OPTIONS", "/x", handler), RangeError);
  assert.throws(() => router.add("GET", "/x", "not a function"), TypeError);
});

test("createRouter prefers the most specific matching route regardless of registration order", () => {
  const router = createRouter();
  const wildcard = () => "wildcard";
  const param = () => "param";
  const literal = () => "literal";
  router
    .add("GET", "/users/*rest", wildcard)
    .add("GET", "/users/:id", param)
    .add("GET", "/users/me", literal);
  assert.equal(router.match("GET", "/users/me").handler, literal);
  assert.equal(router.match("GET", "/users/42").handler, param);
  assert.equal(router.match("GET", "/users/42/posts").handler, wildcard);
  assert.throws(() => router.add("GET", "/users/:name", param), RangeError);
});

console.log(passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
`;

const ROUTER_HIDDEN = String.raw`import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { parseQuery, buildQuery } from "./src/query.mjs";
import { splitUrl, pathSegments } from "./src/path.mjs";
import { compilePattern, matchCompiled, matchPath } from "./src/matcher.mjs";
import { createRouter } from "./src/router.mjs";

const results = [];

function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

check("parseQuery handles nullish input, empty parts, values with =, and repeats", () => {
  assert.deepEqual(parseQuery(undefined), {});
  assert.deepEqual(parseQuery(null), {});
  assert.deepEqual(parseQuery(""), {});
  assert.deepEqual(parseQuery("?"), {});
  assert.deepEqual(parseQuery("?a=1&&b&c=&d=a=b%3Dc&a=2&a=3"), {
    a: ["1", "2", "3"],
    b: "",
    c: "",
    d: "a=b=c",
  });
  assert.deepEqual(parseQuery("flag=yes&=v"), { flag: "yes", "": "v" });
  assert.deepEqual(parseQuery("x=one+two%20three%2Bfour"), { x: "one two three+four" });
  assert.deepEqual(parseQuery("k%20ey=v%2F1"), { "k ey": "v/1" });
  assert.deepEqual(parseQuery("a=b&a=c"), { a: ["b", "c"] });
  assert.throws(() => parseQuery("a=%zz"), RangeError);
  assert.throws(() => parseQuery("a=%E0%A4%A"), RangeError);
  assert.throws(() => parseQuery(42), TypeError);
  assert.throws(() => parseQuery({}), TypeError);
});

check("parseQuery keeps keys like __proto__ as safe own properties", () => {
  const result = parseQuery("__proto__=x&constructor=y&prototype=z");
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.equal(Object.hasOwn(result, "__proto__"), true);
  assert.equal(Object.hasOwn(result, "constructor"), true);
  assert.equal(result["__proto__"], "x");
  assert.equal(result.constructor, "y");
  assert.equal(result.prototype, "z");
  assert.equal({}.x, undefined);
  const repeated = parseQuery("__proto__=a&__proto__=b");
  assert.equal(Object.getPrototypeOf(repeated), Object.prototype);
  assert.equal(Object.hasOwn(repeated, "__proto__"), true);
  assert.deepEqual(repeated["__proto__"], ["a", "b"]);
});

check("buildQuery encodes, repeats arrays, validates values, and round-trips", () => {
  assert.equal(buildQuery({ a: 1, b: true, c: "x y", "k&=": "v=1" }), "a=1&b=true&c=x%20y&k%26%3D=v%3D1");
  assert.equal(buildQuery({ q: "a+b" }), "q=a%2Bb");
  assert.equal(buildQuery({ tags: ["a", null, "b c", undefined], empty: [], nil: null, undef: undefined }), "tags=a&tags=b%20c");
  assert.equal(buildQuery({ only: "" }), "only=");
  assert.equal(buildQuery({}), "");
  const params = { q: "a b+c", tags: ["1", "2"], empty: "", skip: null };
  assert.deepEqual(parseQuery(buildQuery(params)), { q: "a b+c", tags: ["1", "2"], empty: "" });
  assert.deepEqual(parseQuery("?" + buildQuery(params)), {
    q: "a b+c",
    tags: ["1", "2"],
    empty: "",
  });
  for (const bad of [null, undefined, [], "x", 5]) {
    assert.throws(() => buildQuery(bad), TypeError);
  }
  for (const bad of [NaN, Infinity, -Infinity, {}, [["a"]], () => 1, Symbol("s"), 10n]) {
    assert.throws(() => buildQuery({ x: bad }), TypeError, String(typeof bad));
  }
});

check("splitUrl and pathSegments strip fragments/query and normalize empty segments", () => {
  assert.deepEqual(splitUrl("/a/b?x=1&y=2#frag"), { pathname: "/a/b", search: "x=1&y=2" });
  assert.deepEqual(splitUrl("/a#frag?x=1"), { pathname: "/a", search: "" });
  assert.deepEqual(splitUrl("/a?x=1?y=2"), { pathname: "/a", search: "x=1?y=2" });
  assert.deepEqual(splitUrl("/a/"), { pathname: "/a/", search: "" });
  assert.deepEqual(splitUrl("/"), { pathname: "/", search: "" });
  for (const bad of [null, undefined, 5, {}]) assert.throws(() => splitUrl(bad), TypeError);
  for (const bad of ["", "a/b", "?x=1"]) assert.throws(() => splitUrl(bad), RangeError);

  assert.deepEqual(pathSegments("/"), []);
  assert.deepEqual(pathSegments("///"), []);
  assert.deepEqual(pathSegments("/a//b///c/"), ["a", "b", "c"]);
  assert.deepEqual(pathSegments("/a%2Fb/c"), ["a%2Fb", "c"]);
  for (const bad of [null, undefined, 5, {}]) assert.throws(() => pathSegments(bad), TypeError);
  for (const bad of ["", "a/b"]) assert.throws(() => pathSegments(bad), RangeError);
});

check("compilePattern rejects invalid patterns and accepts root/trailing slashes", () => {
  assert.throws(() => compilePattern(null), TypeError);
  assert.throws(() => compilePattern(42), TypeError);
  for (const bad of [
    "", "users", "/users//posts", "//", "/a//", "/users?x=1", "/users#top",
    "/:", "/*", "/:1bad", "/:bad-name", "/*bad-name", "/a/:id/:id", "/a/*rest/:x",
    "/a/:id/*id", "/a/*one/*two", "/:bad name",
  ]) {
    assert.throws(() => compilePattern(bad), RangeError, JSON.stringify(bad));
  }
  for (const good of ["/", "/users", "/users/", "/users/:id", "/files/*rest", "/a/:id_2/b", "/:x/*rest", "/a-b/c_d"]) {
    const compiled = compilePattern(good);
    assert.equal(typeof compiled, "object");
  }
});

check("matchPath decodes params and static segments and handles slashes", () => {
  assert.deepEqual(matchPath("/", "/"), { params: {} });
  assert.deepEqual(matchPath("/", "///?x=1".split("?")[0]), { params: {} });
  assert.deepEqual(matchPath("/users/:id", "/users/42/"), { params: { id: "42" } });
  assert.deepEqual(matchPath("/users/:id", "//users///42"), { params: { id: "42" } });
  assert.deepEqual(matchPath("/users/:id/files/:name", "/users/a%20b/files/c%2Bd"), {
    params: { id: "a b", name: "c+d" },
  });
  assert.deepEqual(matchPath("/users/:id", "/users/a+b"), { params: { id: "a+b" } });
  assert.deepEqual(matchPath("/users/:id", "/users/a%2Fb"), { params: { id: "a/b" } });
  assert.deepEqual(matchPath("/hello world/:who", "/hello%20world/Ada%20L"), {
    params: { who: "Ada L" },
  });
  assert.deepEqual(matchPath("/users/:id", "/users"), null);
  assert.deepEqual(matchPath("/users/:id", "/users/1/extra"), null);
  assert.deepEqual(matchPath("/users/me", "/users/you"), null);
});

check("matchPath malformed encoding and input validation", () => {
  assert.throws(() => matchPath("/users/:id", "/users/%zz"), RangeError);
  assert.throws(() => matchPath("/users/:id", "/users/%E0%A4%A"), RangeError);
  assert.throws(() => matchPath("/a/:id", "/a/%"), RangeError);
  assert.throws(() => matchCompiled(compilePattern("/a"), 5), TypeError);
  assert.throws(() => matchCompiled(compilePattern("/a"), "relative"), RangeError);
  assert.throws(() => matchPath("/a/:id", "relative"), RangeError);
});

check("matchPath wildcards consume zero or more decoded segments", () => {
  assert.deepEqual(matchPath("/files/*rest", "/files"), { params: { rest: "" } });
  assert.deepEqual(matchPath("/files/*rest", "/files/"), { params: { rest: "" } });
  assert.deepEqual(matchPath("/files/*rest", "/files/a/b/c"), { params: { rest: "a/b/c" } });
  assert.deepEqual(matchPath("/files/*rest", "/files/a%2Fb/c%20d"), { params: { rest: "a/b/c d" } });
  assert.deepEqual(matchPath("/*rest", "/"), { params: { rest: "" } });
  assert.deepEqual(matchPath("/*rest", "/a/b"), { params: { rest: "a/b" } });
  assert.deepEqual(matchPath("/a/:id/*rest", "/a/7"), { params: { id: "7", rest: "" } });
  assert.deepEqual(matchPath("/a/*rest", "/b/c"), null);
});

function makeRouter() {
  const calls = [];
  const handlers = {};
  for (const name of ["root", "static", "param", "wild", "files", "thirdStatic", "thirdParam", "wildParam"]) {
    handlers[name] = (value) => {
      calls.push([name, value]);
      return name;
    };
  }
  return { calls, handlers };
}

check("createRouter validates add and detects duplicate shapes", () => {
  const { calls, handlers } = makeRouter();
  const router = createRouter();
  assert.equal(router.add("get", "/u/:id", handlers.param), router);
  for (const bad of [null, 42, {}]) {
    assert.throws(() => router.add(bad, "/x", handlers.param), TypeError);
    assert.throws(() => router.match(bad, "/x"), TypeError);
  }
  for (const bad of ["OPTIONS", "HEAD", "", "  "]) {
    assert.throws(() => router.add(bad, "/x", handlers.param), RangeError);
    assert.throws(() => router.match(bad, "/x"), RangeError);
  }
  for (const bad of [null, "fn", 5, {}]) {
    assert.throws(() => router.add("GET", "/x", bad), TypeError);
  }
  assert.throws(() => router.add("GET", "relative", handlers.param), RangeError);
  assert.throws(() => router.add("GET", "/u/:name", handlers.param), RangeError);
  assert.throws(() => router.add("GET", "/u/:id/", handlers.param), RangeError);
  assert.equal(router.add("POST", "/u/:id", handlers.static), router);
  router.add("GET", "/u/*rest", handlers.wild);
  assert.throws(() => router.add("GET", "/u/*all", handlers.wild), RangeError);
  assert.throws(() => router.add("GET", "/u/*rest/", handlers.wild), RangeError);
  assert.equal(calls.length, 0);
});

check("createRouter matches methods, query, raw path, and matches are fresh", () => {
  const { calls, handlers } = makeRouter();
  const router = createRouter().add("get", "/users/:id", handlers.param).add("GET", "/", handlers.root);
  const first = router.match("Get", "/users/a%20b/?q=hello+world&tag=1&tag=2#frag");
  assert.equal(first.handler, handlers.param);
  assert.equal(first.method, "GET");
  assert.deepEqual(first.params, { id: "a b" });
  assert.deepEqual(first.query, { q: "hello world", tag: ["1", "2"] });
  assert.equal(first.path, "/users/a%20b/");
  const second = router.match("GET", "/users/a%20b/?q=hello+world&tag=1&tag=2#frag");
  assert.notEqual(first, second);
  assert.notEqual(first.params, second.params);
  assert.notEqual(first.query, second.query);
  assert.deepEqual(first.params, second.params);
  const root = router.match("get", "/?x=1");
  assert.equal(root.handler, handlers.root);
  assert.deepEqual(root.params, {});
  assert.deepEqual(root.query, { x: "1" });
  assert.equal(root.path, "/");
  assert.equal(router.match("POST", "/users/1"), null);
  assert.equal(router.match("GET", "/unknown"), null);
  assert.equal(calls.length, 0);
});

check("createRouter validates url and propagates query/path encoding errors", () => {
  const { handlers } = makeRouter();
  const router = createRouter().add("GET", "/a/:id", handlers.param);
  for (const bad of [null, 42, {}]) assert.throws(() => router.match("GET", bad), TypeError);
  for (const bad of ["", "a/b"]) assert.throws(() => router.match("GET", bad), RangeError);
  assert.throws(() => router.match("GET", "/a/1?x=%zz"), RangeError);
  assert.throws(() => router.match("GET", "/a/%zz"), RangeError);
});

check("createRouter picks specificity static > param > wildcard > completed end", () => {
  const { handlers } = makeRouter();
  const router = createRouter();
  router
    .add("GET", "/users/*rest", handlers.wild)
    .add("GET", "/users/:id", handlers.param)
    .add("GET", "/users/me", handlers.static);
  assert.equal(router.match("GET", "/users/me").handler, handlers.static);
  assert.deepEqual(router.match("GET", "/users/me").params, {});
  assert.equal(router.match("GET", "/users/42").handler, handlers.param);
  assert.deepEqual(router.match("GET", "/users/42").params, { id: "42" });
  assert.equal(router.match("GET", "/users/42/posts").handler, handlers.wild);
  assert.deepEqual(router.match("GET", "/users/42/posts").params, { rest: "42/posts" });
  assert.equal(router.match("GET", "/users").handler, handlers.wild);
  assert.deepEqual(router.match("GET", "/users").params, { rest: "" });

  const files = createRouter();
  files.add("GET", "/files/*rest", handlers.wild).add("GET", "/files", handlers.files);
  assert.equal(files.match("GET", "/files").handler, handlers.files);
  assert.equal(files.match("GET", "/files/").handler, handlers.files);
  assert.equal(files.match("GET", "/files/a").handler, handlers.wild);

  const mixed = createRouter();
  mixed
    .add("GET", "/a/:x/:y", handlers.thirdParam)
    .add("GET", "/a/:x/*rest", handlers.wildParam)
    .add("GET", "/a/:x/b", handlers.thirdStatic);
  assert.equal(mixed.match("GET", "/a/1/b").handler, handlers.thirdStatic);
  assert.deepEqual(mixed.match("GET", "/a/1/b").params, { x: "1" });
  assert.equal(mixed.match("GET", "/a/1/c").handler, handlers.thirdParam);
  assert.deepEqual(mixed.match("GET", "/a/1/c").params, { x: "1", y: "c" });
  assert.equal(mixed.match("GET", "/a/1/c/d").handler, handlers.wildParam);
  assert.deepEqual(mixed.match("GET", "/a/1/c/d").params, { x: "1", rest: "c/d" });
});

const failures = results.filter((result) => !result.ok);
writeFileSync("hidden-result.json", JSON.stringify({
  passed: results.length - failures.length,
  total: results.length,
  failures: failures.map((result) => ({ name: result.name, error: result.error })),
}, null, 2) + "\n");
if (failures.length > 0) {
  for (const failure of failures) console.error("FAIL " + failure.name + ": " + failure.error);
  process.exit(1);
}
console.log("HIDDEN_CHECK_PASS " + results.length + "/" + results.length);
`;

const ROUTER_FILES = {
  ".gitignore": GITIGNORE,
  "package.json": packageJson("mini-router"),
  "README.md": ROUTER_README,
  "src/query.mjs": ROUTER_QUERY_STARTER,
  "src/path.mjs": ROUTER_PATH_STARTER,
  "src/matcher.mjs": ROUTER_MATCHER_STARTER,
  "src/router.mjs": ROUTER_ROUTER_STARTER,
  "tests/run.mjs": ROUTER_VISIBLE_TESTS,
};

const TASK_ROUTER = {
  id: "mini-router",
  task: ROUTER_TASK,
  files: ROUTER_FILES,
  expectedFiles: ["src/query.mjs", "src/path.mjs", "src/matcher.mjs", "src/router.mjs"],
  hiddenTest: ROUTER_HIDDEN,
};

const APPLICATION_TASKS = [TASK_PRICING, TASK_LOGS, TASK_ROUTER];

export { APPLICATION_TASKS };
export default APPLICATION_TASKS;
