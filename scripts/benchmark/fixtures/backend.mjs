// Offline benchmark fixtures for realistic multi-file Node.js repair/enhancement tasks.
// Each fixture describes a starter repository (files), the public test command (tests/run.mjs),
// the expected amended files, and a root-level hidden check (hiddenTest) that writes
// hidden-result.json with { passed, total, failures: [{ name, error }] }.

const PACKAGE_JSON = JSON.stringify({
  private: true,
  type: "module",
  scripts: { test: "node tests/run.mjs" },
}, null, 2) + "\n";

// ---------------------------------------------------------------------------
// Fixture 1: csv-ledger
// ---------------------------------------------------------------------------

const CSV_LEDGER_README = String.raw`# csv-ledger

Zero-dependency ESM CSV ledger and reporting helpers.

## parseCsv(text)

- Input must be a string (TypeError otherwise).
- A leading UTF-8 BOM (U+FEFF) is ignored.
- Records are separated by LF or CRLF. Empty physical lines outside quoted fields are ignored;
  whitespace-only lines are data rows.
- Fields are comma separated. A field may be quoted with double quotes; quoted fields may contain
  commas, line breaks, and doubled quotes ("" represents one quote character). Whitespace and line
  breaks inside quotes are preserved as-is.
- Quotes are only allowed at the start of a field. A stray quote in an unquoted field, any character
  between a closing quote and the next comma/record break/end of input, and an unterminated quoted
  field throw SyntaxError.
- Returns { headers, rows }. headers is the first record (default []), rows are the remaining
  records as arrays of strings. parseCsv does not enforce equal row lengths.

## parseLedger(text)

Parses CSV text into transactions using parseCsv.

- The header row must contain exactly the five columns id, date, category, description, amount,
  once each. Header names are trimmed and matched case-insensitively; any order is allowed.
  Missing/empty header row, missing columns, unknown columns, or duplicate columns throw RangeError.
- Every data row must have exactly headers.length fields; otherwise throw RangeError.
- id, date, category and amount are trimmed; description is preserved verbatim (may be empty).
- id and category must be non-empty after trimming.
- date must be a real calendar date in YYYY-MM-DD form (for example 2024-02-29 is valid, 2023-02-29
  and 2024-13-01 are not) or throw RangeError.
- category is normalized to lower case.
- amount must match ^[+-]?\d+(?:\.\d{1,2})?$ after trimming (plain decimal with at most two
  fraction digits; no exponents, separators or spaces) and must fit in a safe integer number of
  cents, otherwise throw RangeError.
- Returns transactions { id, date, category, description, amountCents } where amountCents is a
  signed integer number of cents; -0 is normalized to 0.
- When an id appears more than once, the last occurrence wins. The returned array is ordered by the
  position of each id's last occurrence.

## Report helpers

summarizeTransactions(transactions) throws TypeError if transactions is not an array and returns:

{ transactionCount, totalCents, incomeCents, expenseCents, categories }

- incomeCents is the sum of positive amountCents values; expenseCents is the sum of negative
  amountCents values (so incomeCents + expenseCents === totalCents).
- categories is sorted by category name using code-unit order and contains
  { category, count, totalCents, averageCents } for every category present.
- averageCents is totalCents / count rounded to the nearest integer with ties rounded away from zero.

buildReport(text) parses text with parseLedger and returns summarizeTransactions of the result.

## Tests

Run node tests/run.mjs.
`;

const CSV_LEDGER_PACKAGE = PACKAGE_JSON.replace('"scripts"', '"name": "csv-ledger",\n  "scripts"');

const CSV_LEDGER_INITIAL = {
  "package.json": CSV_LEDGER_PACKAGE,
  "README.md": CSV_LEDGER_README,
  "src/index.mjs": String.raw`export { parseCsv } from "./csv.mjs";
export { parseLedger } from "./ledger.mjs";
export { summarizeTransactions, buildReport } from "./report.mjs";
`,
  "src/csv.mjs": String.raw`// CSV parser. This starter implementation is incomplete.
export function parseCsv(text) {
  const lines = String(text).split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const records = lines.map((line) => line.split(","));
  const headers = records[0] ?? [];
  return { headers, rows: records.slice(1) };
}
`,
  "src/ledger.mjs": String.raw`// Ledger normalization. This starter implementation is incomplete.
import { parseCsv } from "./csv.mjs";

export function parseLedger(text) {
  const { headers, rows } = parseCsv(text);
  const col = {
    id: headers.indexOf("id"),
    date: headers.indexOf("date"),
    category: headers.indexOf("category"),
    description: headers.indexOf("description"),
    amount: headers.indexOf("amount"),
  };
  return rows.map((row) => ({
    id: row[col.id],
    date: row[col.date],
    category: row[col.category],
    description: row[col.description],
    amountCents: Math.round(Number(row[col.amount]) * 100),
  }));
}
`,
  "src/report.mjs": String.raw`// Report helpers. This starter implementation is incomplete.
import { parseLedger } from "./ledger.mjs";

export function summarizeTransactions(transactions) {
  let totalCents = 0;
  let incomeCents = 0;
  let expenseCents = 0;
  const categories = [];
  for (const txn of transactions) {
    totalCents += txn.amountCents;
    if (txn.amountCents > 0) incomeCents += txn.amountCents;
    else expenseCents += Math.abs(txn.amountCents);
    let entry = categories.find((item) => item.category === txn.category);
    if (!entry) {
      entry = { category: txn.category, count: 0, totalCents: 0, averageCents: 0 };
      categories.push(entry);
    }
    entry.count += 1;
    entry.totalCents += txn.amountCents;
  }
  for (const entry of categories) {
    entry.averageCents = Math.trunc(entry.totalCents / entry.count);
  }
  return {
    transactionCount: transactions.length,
    totalCents,
    incomeCents,
    expenseCents,
    categories,
  };
}

export function buildReport(text) {
  return summarizeTransactions(parseLedger(text));
}
`,
  "tests/run.mjs": String.raw`import assert from "node:assert/strict";
import { parseCsv, parseLedger, summarizeTransactions, buildReport } from "../src/index.mjs";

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

const HEADER = "id,date,category,description,amount";

test("parseCsv parses simple CSV and ignores trailing newline", () => {
  const parsed = parseCsv("a,b\r\n1,2\r\n3,4\r\n");
  assert.deepEqual(parsed, { headers: ["a", "b"], rows: [["1", "2"], ["3", "4"]] });
});

test("parseCsv handles quoted fields, escaped quotes and embedded newlines", () => {
  const parsed = parseCsv('name,note\n"Smith, Ada","said ""hi"""\n"multi\nline",plain\n');
  assert.deepEqual(parsed.headers, ["name", "note"]);
  assert.deepEqual(parsed.rows, [["Smith, Ada", 'said "hi"'], ["multi\nline", "plain"]]);
});

test("parseCsv rejects malformed quoting", () => {
  assert.throws(() => parseCsv('a\n"unterminated'), SyntaxError);
  assert.throws(() => parseCsv('a\nfoo"bar'), SyntaxError);
  assert.throws(() => parseCsv('a\n"x"y'), SyntaxError);
});

test("parseLedger parses columns in any order with case-insensitive headers", () => {
  const text = "Amount, ID ,Date,Category,Description\n1.25, t1 ,2024-03-01, Food ,  lunch  \n-0.50,t2,2024-03-02,Travel,bus\n";
  const txns = parseLedger(text);
  assert.deepEqual(txns, [
    { id: "t1", date: "2024-03-01", category: "food", description: "  lunch  ", amountCents: 125 },
    { id: "t2", date: "2024-03-02", category: "travel", description: "bus", amountCents: -50 },
  ]);
});

test("parseLedger validates rows and field values", () => {
  assert.throws(() => parseLedger("id,date,category,description,amount\n1,2024-01-01,food,x,1.234\n"), RangeError);
  assert.throws(() => parseLedger("id,date,category,description,amount\n1,2023-02-29,food,x,1.00\n"), RangeError);
  assert.throws(() => parseLedger("id,date,category,description,amount\n1,2024-01-01,food,x\n"), RangeError);
  assert.throws(() => parseLedger("id,date,category,amount\n1,2024-01-01,food,1.00\n"), RangeError);
});

test("parseLedger keeps the last duplicate id in last-occurrence order", () => {
  const text = HEADER + "\nx,2024-01-01,food,first,1.00\ny,2024-01-01,food,keep,2.00\nx,2024-01-01,food,second,3.00\n";
  const txns = parseLedger(text);
  assert.deepEqual(txns.map((t) => [t.id, t.description, t.amountCents]), [["y", "keep", 200], ["x", "second", 300]]);
});

test("summarizeTransactions and buildReport aggregate totals", () => {
  const text = HEADER + "\na,2024-01-01,food,coffee,2.50\nb,2024-01-01,travel,bus,-1.25\nc,2024-01-01,food,cake,3.25\n";
  const report = buildReport(text);
  assert.deepEqual(report, {
    transactionCount: 3,
    totalCents: 450,
    incomeCents: 575,
    expenseCents: -125,
    categories: [
      { category: "food", count: 2, totalCents: 575, averageCents: 288 },
      { category: "travel", count: 1, totalCents: -125, averageCents: -125 },
    ],
  });
  assert.deepEqual(summarizeTransactions([]), { transactionCount: 0, totalCents: 0, incomeCents: 0, expenseCents: 0, categories: [] });
});

console.log(passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
`,
};

const CSV_LEDGER_HIDDEN = String.raw`import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { parseCsv, parseLedger, summarizeTransactions, buildReport } from "./src/index.mjs";

const results = [];

function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

const HEADER = "id,date,category,description,amount";

check("parseCsv strips a BOM, skips blank lines and handles CRLF", () => {
  const parsed = parseCsv(String.fromCharCode(0xFEFF) + "a,b\r\n1,2\r\n\r\n3,4\r\n");
  assert.deepEqual(parsed, { headers: ["a", "b"], rows: [["1", "2"], ["3", "4"]] });
  assert.deepEqual(parseCsv("a\n   \n"), { headers: ["a"], rows: [["   "]] });
  assert.deepEqual(parseCsv(""), { headers: [], rows: [] });
});

check("parseCsv preserves quoted CRLF, escaped quotes and quoted empty fields", () => {
  const parsed = parseCsv('a,b\r\n"x\r\ny","he said ""ok"""\r\n"",2\r\n');
  assert.deepEqual(parsed.headers, ["a", "b"]);
  assert.deepEqual(parsed.rows, [["x\r\ny", 'he said "ok"'], ["", "2"]]);
  assert.deepEqual(parseCsv("a\n1\n2").rows, [["1"], ["2"]]);
});

check("parseCsv rejects malformed quoting and non-string input", () => {
  assert.throws(() => parseCsv('a\n"unterminated'), SyntaxError);
  assert.throws(() => parseCsv('a\nfoo"bar'), SyntaxError);
  assert.throws(() => parseCsv('a\n"x"y'), SyntaxError);
  assert.throws(() => parseCsv('a\n"x" ,y'), SyntaxError);
  assert.throws(() => parseCsv(null), TypeError);
  assert.throws(() => parseCsv(42), TypeError);
});

check("parseLedger rejects malformed headers", () => {
  assert.throws(() => parseLedger(""), RangeError);
  assert.throws(() => parseLedger("id,date,category,description\n1,2024-01-01,food,x\n"), RangeError);
  assert.throws(() => parseLedger("id,date,category,description,amount,note\n1,2024-01-01,food,x,1.00,y\n"), RangeError);
  assert.throws(() => parseLedger("ID,id,date,category,description,amount\n1,2,2024-01-01,food,x,1.00\n"), RangeError);
  assert.throws(() => parseLedger(" , , , , \n"), RangeError);
});

check("parseLedger rejects rows with the wrong number of fields", () => {
  const text = HEADER + "\na,2024-01-01,food,note,1.00,extra\n";
  assert.throws(() => parseLedger(text), RangeError);
  assert.throws(() => parseLedger(HEADER + "\na,2024-01-01,food\n"), RangeError);
});

check("parseLedger validates calendar dates", () => {
  const good = HEADER + "\na,2024-02-29,food,leap,1.00\nb,2000-02-29,food,leap2,1.00\n";
  assert.equal(parseLedger(good).length, 2);
  for (const bad of [
    "2023-02-29", "1900-02-29", "2024-00-10", "2024-13-01", "2024-04-31",
    "2024-1-01", "2024-01-01T00:00:00Z", "2024/01/01", "0000-01-00",
  ]) {
    const text = HEADER + "\na," + bad + ",food,note,1.00\n";
    assert.throws(() => parseLedger(text), RangeError, bad);
  }
});

check("parseLedger converts amounts to exact integer cents", () => {
  const clean = "id,date,category,description,amount\n" +
    "a,2024-01-01,food,one,+12.3\n" +
    "b,2024-01-01,food,two, 0.05 \n" +
    "c,2024-01-01,food,three,-0.00\n" +
    "d,2024-01-01,food,four,-7\n" +
    "e,2024-01-01,food,five,90071992547409.91\n";
  const txns = parseLedger(clean);
  assert.deepEqual(txns.map((t) => t.amountCents), [1230, 5, 0, -700, 9007199254740991]);
  assert.ok(!Object.is(txns[2].amountCents, -0));
  for (const bad of ["1.234", "1e3", "5.", ".5", "1,000", "", "+", "abc", "- 1.00", "90071992547409.92"]) {
    const line = bad.includes(",") ? '1,2024-01-01,food,x,"' + bad + '"\n' : "1,2024-01-01,food,x," + bad + "\n";
    assert.throws(() => parseLedger(HEADER + "\n" + line), RangeError, JSON.stringify(bad));
  }
});

check("parseLedger normalizes categories and preserves descriptions", () => {
  const text = HEADER + '\n  t1  , 2024-01-01 ,  FOOD ,"  My, Note  ",1.00\n';
  const txns = parseLedger(text);
  assert.equal(txns.length, 1);
  assert.deepEqual(txns[0], {
    id: "t1",
    date: "2024-01-01",
    category: "food",
    description: "  My, Note  ",
    amountCents: 100,
  });
  assert.throws(() => parseLedger(HEADER + "\n ,2024-01-01,food,x,1.00\n"), RangeError);
  assert.throws(() => parseLedger(HEADER + "\n z ,2024-01-01, ,x,1.00\n"), RangeError);
});

check("parseLedger deduplicates ids using last occurrence order", () => {
  const rows = [
    "a,2024-01-01,food,one,1.00",
    "b,2024-01-01,food,two,2.00",
    "a,2024-01-01,food,three,3.00",
    "c,2024-01-01,food,four,4.00",
    "b,2024-01-01,food,five,5.00",
  ];
  const txns = parseLedger(HEADER + "\n" + rows.join("\n") + "\n");
  assert.deepEqual(txns.map((t) => [t.id, t.description, t.amountCents]), [
    ["a", "three", 300],
    ["c", "four", 400],
    ["b", "five", 500],
  ]);
});

check("summarizeTransactions sorts categories and rounds half away from zero", () => {
  const txns = [
    { id: "1", date: "2024-01-01", category: "zeta", description: "", amountCents: 3 },
    { id: "2", date: "2024-01-01", category: "zeta", description: "", amountCents: 0 },
    { id: "3", date: "2024-01-01", category: "alpha", description: "", amountCents: -3 },
    { id: "4", date: "2024-01-01", category: "alpha", description: "", amountCents: 0 },
    { id: "5", date: "2024-01-01", category: "mid", description: "", amountCents: -5 },
    { id: "6", date: "2024-01-01", category: "mid", description: "", amountCents: 0 },
    { id: "7", date: "2024-01-01", category: "low", description: "", amountCents: 4 },
    { id: "8", date: "2024-01-01", category: "low", description: "", amountCents: 0 },
    { id: "9", date: "2024-01-01", category: "low", description: "", amountCents: 0 },
  ];
  const report = summarizeTransactions(txns);
  assert.equal(report.transactionCount, 9);
  assert.equal(report.totalCents, -1);
  assert.equal(report.incomeCents, 7);
  assert.equal(report.expenseCents, -8);
  assert.deepEqual(report.categories, [
    { category: "alpha", count: 2, totalCents: -3, averageCents: -2 },
    { category: "low", count: 3, totalCents: 4, averageCents: 1 },
    { category: "mid", count: 2, totalCents: -5, averageCents: -3 },
    { category: "zeta", count: 2, totalCents: 3, averageCents: 2 },
  ]);
  assert.throws(() => summarizeTransactions("nope"), TypeError);
  assert.throws(() => summarizeTransactions(null), TypeError);
});

check("buildReport handles an end-to-end file with BOM, CRLF, quotes and duplicates", () => {
  const text = String.fromCharCode(0xFEFF) + " Description ,Amount,Category,Date,id\r\n" +
    '"widget, blue",10.00, Hardware ,2024-02-29,a\r\n' +
    '"line1\r\nline2",-2.50,Hardware,2024-03-01,b\r\n' +
    "dup,-0.05,  food ,2024-03-02,a\r\n";
  const report = buildReport(text);
  assert.deepEqual(report, {
    transactionCount: 2,
    totalCents: -255,
    incomeCents: 0,
    expenseCents: -255,
    categories: [
      { category: "food", count: 1, totalCents: -5, averageCents: -5 },
      { category: "hardware", count: 1, totalCents: -250, averageCents: -250 },
    ],
  });
});

check("buildReport returns an empty summary for a header-only file", () => {
  assert.deepEqual(buildReport(HEADER + "\r\n"), {
    transactionCount: 0,
    totalCents: 0,
    incomeCents: 0,
    expenseCents: 0,
    categories: [],
  });
});

const failures = results.filter((result) => !result.ok);
writeFileSync("hidden-result.json", JSON.stringify({
  passed: results.length - failures.length,
  total: results.length,
  failures,
}, null, 2) + "\n");
if (failures.length > 0) {
  for (const failure of failures) console.error("FAIL " + failure.name + ": " + failure.error);
  process.exit(1);
}
console.log("HIDDEN_CHECK_PASS " + results.length + "/" + results.length);
`;

// ---------------------------------------------------------------------------
// Fixture 2: sliding-rate-limiter
// ---------------------------------------------------------------------------

const RATE_LIMITER_README = String.raw`# sliding-rate-limiter

Zero-dependency ESM sliding-window rate limiter and tiny HTTP adapter.

## SlidingWindow

new SlidingWindow({ limit, windowMs }) creates a per-window log. limit and windowMs must be positive
integers, otherwise the constructor throws RangeError.

Timestamps passed as now must be finite numbers (TypeError otherwise). They are expected to be
non-decreasing. An event recorded at time t stops counting at time t + windowMs: at now it is active
only while now - t < windowMs. Events at exactly now - windowMs are expired.

- peek(now = Date.now()) does not record an event. Returns { allowed, remaining, retryAfterMs }.
- consume(now = Date.now()) records the event when allowed. Returns the same shape.
  allowed is true when fewer than limit events are active. remaining is limit minus the number of
  active events after peek/consume (never negative). retryAfterMs is 0 when allowed; when rejected
  it is the number of milliseconds until the oldest active event expires
  (oldest + windowMs - now).
- reset() removes all recorded events.

## RateLimiter

new RateLimiter({ limit, windowMs, maxKeys = 1000 }) keeps one SlidingWindow per key.
limit, windowMs and maxKeys must be positive integers; otherwise throw RangeError.

- consume(key, now = Date.now()) and peek(key, now = Date.now()) delegate to that key's window.
  key must be a non-empty string (TypeError otherwise).
- reset(key) removes that key and returns true if the key existed, false otherwise.
  key must be a non-empty string (TypeError otherwise).
- keyCount returns the number of stored keys.
- LRU eviction: consume/peek mark an existing key as most recently used. When consume creates a new
  key while keyCount would exceed maxKeys, the least recently used key is evicted first. peek on an
  unknown key does not create or evict anything and returns { allowed: true, remaining: limit,
  retryAfterMs: 0 }.
- limit, windowMs and maxKeys are readable properties.

## handleRequest

handleRequest(limiter, request, now = Date.now()) returns { status, headers, body }.

- request = { method, path, headers }. Header names are matched case-insensitively. The API key
  comes from the x-api-key header, trimmed. A missing or blank key returns status 400 with
  headers { "content-type": "application/json" } and body { error: "missing api key" }.
- method is compared case-insensitively. Recognized routes:
  - GET /quota: calls limiter.peek, never consumes quota. Returns 200 with body
    { allowed, limit, remaining }.
  - POST /submit: calls limiter.consume. When allowed returns 200 with body
    { accepted: true, limit, remaining }. When rejected returns 429 with body
    { accepted: false, limit, remaining: 0, retryAfterMs }.
- Any other method/path returns 404 with body { error: "not found" }.
- Response headers are lower-case keys and always include "content-type": "application/json".
  /quota and /submit responses also include "x-ratelimit-limit" and "x-ratelimit-remaining" as
  decimal strings. A 429 response additionally includes
  "retry-after": String(Math.ceil(retryAfterMs / 1000)).

## Tests

Run node tests/run.mjs.
`;

const RATE_LIMITER_PACKAGE = PACKAGE_JSON.replace('"scripts"', '"name": "sliding-rate-limiter",\n  "scripts"');

const RATE_LIMITER_INITIAL = {
  "package.json": RATE_LIMITER_PACKAGE,
  "README.md": RATE_LIMITER_README,
  "src/index.mjs": String.raw`export { SlidingWindow } from "./window.mjs";
export { RateLimiter } from "./limiter.mjs";
export { handleRequest } from "./http.mjs";
`,
  "src/window.mjs": String.raw`// Sliding window log. This starter implementation is incomplete.
export class SlidingWindow {
  constructor({ limit, windowMs } = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.events = [];
  }

  _active(now) {
    while (this.events.length > 0 && this.events[0] < now - this.windowMs) {
      this.events.shift();
    }
    return this.events;
  }

  peek(now = Date.now()) {
    const active = this._active(now);
    const allowed = active.length <= this.limit;
    return {
      allowed,
      remaining: Math.max(0, this.limit - active.length),
      retryAfterMs: allowed ? 0 : active[0] + this.windowMs - now,
    };
  }

  consume(now = Date.now()) {
    const decision = this.peek(now);
    if (decision.allowed) {
      this.events.push(now);
      decision.remaining = Math.max(0, this.limit - this.events.length);
    }
    return decision;
  }

  reset() {
    this.events = [];
  }
}
`,
  "src/limiter.mjs": String.raw`// Keyed rate limiter. This starter implementation is incomplete.
import { SlidingWindow } from "./window.mjs";

export class RateLimiter {
  constructor({ limit, windowMs, maxKeys = 1000 } = {}) {
    this._window = new SlidingWindow({ limit, windowMs });
    this.limit = limit;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
  }

  consume(key, now = Date.now()) {
    return this._window.consume(now);
  }

  peek(key, now = Date.now()) {
    return this._window.peek(now);
  }

  reset(key) {
    this._window.reset();
    return true;
  }

  get keyCount() {
    return 1;
  }
}
`,
  "src/http.mjs": String.raw`// Tiny HTTP adapter. This starter implementation is incomplete.
export function handleRequest(limiter, request, now = Date.now()) {
  const base = { "content-type": "application/json" };
  const headers = request && request.headers ? request.headers : {};
  const key = headers["x-api-key"];
  if (!key || String(key).trim() === "") {
    return { status: 400, headers: base, body: { error: "missing api key" } };
  }
  const method = String(request.method || "").toUpperCase();
  if (method === "GET" && request.path === "/quota") {
    const decision = limiter.consume(key, now);
    return {
      status: 200,
      headers: {
        ...base,
        "x-ratelimit-limit": String(limiter.limit),
        "x-ratelimit-remaining": String(decision.remaining),
      },
      body: { allowed: decision.allowed, limit: limiter.limit, remaining: decision.remaining },
    };
  }
  if (method === "POST" && request.path === "/submit") {
    const decision = limiter.consume(key, now);
    if (decision.allowed) {
      return {
        status: 200,
        headers: {
          ...base,
          "x-ratelimit-limit": String(limiter.limit),
          "x-ratelimit-remaining": String(decision.remaining),
        },
        body: { accepted: true, limit: limiter.limit, remaining: decision.remaining },
      };
    }
    return {
      status: 429,
      headers: {
        ...base,
        "x-ratelimit-limit": String(limiter.limit),
        "x-ratelimit-remaining": "0",
        "retry-after": String(Math.round(decision.retryAfterMs / 1000)),
      },
      body: { accepted: false, limit: limiter.limit, remaining: 0, retryAfterMs: decision.retryAfterMs },
    };
  }
  return { status: 404, headers: base, body: { error: "not found" } };
}
`,
  "tests/run.mjs": String.raw`import assert from "node:assert/strict";
import { SlidingWindow, RateLimiter, handleRequest } from "../src/index.mjs";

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

test("SlidingWindow allows up to limit and denies afterwards", () => {
  const window = new SlidingWindow({ limit: 2, windowMs: 1000 });
  assert.deepEqual(window.consume(0), { allowed: true, remaining: 1, retryAfterMs: 0 });
  assert.deepEqual(window.consume(100), { allowed: true, remaining: 0, retryAfterMs: 0 });
  assert.deepEqual(window.consume(500), { allowed: false, remaining: 0, retryAfterMs: 500 });
  assert.deepEqual(window.peek(600), { allowed: false, remaining: 0, retryAfterMs: 400 });
});

test("SlidingWindow expires events once the window has passed", () => {
  const window = new SlidingWindow({ limit: 1, windowMs: 1000 });
  assert.equal(window.consume(0).allowed, true);
  assert.equal(window.peek(999).allowed, false);
  assert.deepEqual(window.consume(1000), { allowed: true, remaining: 0, retryAfterMs: 0 });
});

test("SlidingWindow validates arguments", () => {
  assert.throws(() => new SlidingWindow({ limit: 0, windowMs: 10 }), RangeError);
  assert.throws(() => new SlidingWindow({ limit: 1, windowMs: 0 }), RangeError);
  const window = new SlidingWindow({ limit: 1, windowMs: 10 });
  assert.throws(() => window.peek(NaN), TypeError);
  window.reset();
  assert.equal(window.peek(100).allowed, true);
});

test("RateLimiter isolates keys and resets them", () => {
  const limiter = new RateLimiter({ limit: 1, windowMs: 1000 });
  assert.equal(limiter.consume("a", 0).allowed, true);
  assert.equal(limiter.consume("b", 0).allowed, true);
  assert.deepEqual(limiter.consume("a", 10), { allowed: false, remaining: 0, retryAfterMs: 990 });
  assert.equal(limiter.peek("b", 10).remaining, 0);
  assert.equal(limiter.reset("a"), true);
  assert.equal(limiter.reset("a"), false);
  assert.equal(limiter.consume("a", 20).allowed, true);
});

test("RateLimiter evicts least recently used keys", () => {
  const limiter = new RateLimiter({ limit: 5, windowMs: 1000, maxKeys: 2 });
  limiter.consume("a", 0);
  limiter.consume("b", 0);
  limiter.peek("a", 5);
  limiter.consume("c", 10);
  assert.equal(limiter.keyCount, 2);
  assert.equal(limiter.peek("b", 20).remaining, 5);
  assert.equal(limiter.peek("a", 20).remaining, 4);
});

test("handleRequest manages quota and submit routes", () => {
  const limiter = new RateLimiter({ limit: 2, windowMs: 2500 });
  const quota = handleRequest(limiter, { method: "GET", path: "/quota", headers: { "X-API-Key": " key1 " } }, 0);
  assert.equal(quota.status, 200);
  assert.deepEqual(quota.body, { allowed: true, limit: 2, remaining: 2 });
  assert.equal(quota.headers["x-ratelimit-limit"], "2");
  assert.equal(quota.headers["x-ratelimit-remaining"], "2");
  const first = handleRequest(limiter, { method: "POST", path: "/submit", headers: { "x-api-key": "key1" } }, 0);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { accepted: true, limit: 2, remaining: 1 });
  const second = handleRequest(limiter, { method: "POST", path: "/submit", headers: { "x-api-key": "key1" } }, 100);
  assert.equal(second.status, 200);
  assert.equal(second.body.remaining, 0);
  const denied = handleRequest(limiter, { method: "POST", path: "/submit", headers: { "x-api-key": "key1" } }, 1100);
  assert.equal(denied.status, 429);
  assert.deepEqual(denied.body, { accepted: false, limit: 2, remaining: 0, retryAfterMs: 1400 });
  assert.equal(denied.headers["retry-after"], "2");
});

test("handleRequest rejects missing keys and unknown routes", () => {
  const limiter = new RateLimiter({ limit: 1, windowMs: 1000 });
  assert.equal(handleRequest(limiter, { method: "POST", path: "/submit", headers: {} }, 0).status, 400);
  assert.equal(handleRequest(limiter, { method: "POST", path: "/submit", headers: { "x-api-key": "   " } }, 0).status, 400);
  assert.equal(handleRequest(limiter, { method: "GET", path: "/other", headers: { "x-api-key": "k" } }, 0).status, 404);
});

console.log(passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
`,
};

const RATE_LIMITER_HIDDEN = String.raw`import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { SlidingWindow, RateLimiter, handleRequest } from "./src/index.mjs";

const results = [];

function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

check("SlidingWindow expires events at the exact window boundary", () => {
  const window = new SlidingWindow({ limit: 2, windowMs: 1000 });
  assert.deepEqual(window.consume(0), { allowed: true, remaining: 1, retryAfterMs: 0 });
  assert.deepEqual(window.consume(100), { allowed: true, remaining: 0, retryAfterMs: 0 });
  assert.deepEqual(window.consume(500), { allowed: false, remaining: 0, retryAfterMs: 500 });
  assert.deepEqual(window.peek(999), { allowed: false, remaining: 0, retryAfterMs: 1 });
  assert.deepEqual(window.consume(1000), { allowed: true, remaining: 0, retryAfterMs: 0 });
  assert.deepEqual(window.consume(1000), { allowed: false, remaining: 0, retryAfterMs: 100 });
  assert.deepEqual(window.peek(1100), { allowed: true, remaining: 1, retryAfterMs: 0 });
});

check("SlidingWindow handles same timestamps and limit one", () => {
  const window = new SlidingWindow({ limit: 1, windowMs: 250 });
  assert.deepEqual(window.consume(5), { allowed: true, remaining: 0, retryAfterMs: 0 });
  assert.deepEqual(window.consume(5), { allowed: false, remaining: 0, retryAfterMs: 250 });
  assert.deepEqual(window.peek(254), { allowed: false, remaining: 0, retryAfterMs: 1 });
  assert.deepEqual(window.consume(255), { allowed: true, remaining: 0, retryAfterMs: 0 });
});

check("SlidingWindow peek does not record events and reset clears them", () => {
  const window = new SlidingWindow({ limit: 1, windowMs: 100 });
  assert.deepEqual(window.peek(0), { allowed: true, remaining: 1, retryAfterMs: 0 });
  assert.deepEqual(window.peek(50), { allowed: true, remaining: 1, retryAfterMs: 0 });
  assert.deepEqual(window.consume(50), { allowed: true, remaining: 0, retryAfterMs: 0 });
  assert.deepEqual(window.peek(60), { allowed: false, remaining: 0, retryAfterMs: 90 });
  window.reset();
  assert.deepEqual(window.peek(60), { allowed: true, remaining: 1, retryAfterMs: 0 });
  assert.deepEqual(window.consume(60), { allowed: true, remaining: 0, retryAfterMs: 0 });
});

check("SlidingWindow validates constructor and timestamp arguments", () => {
  for (const bad of [
    undefined,
    {},
    { limit: 0, windowMs: 10 },
    { limit: -1, windowMs: 10 },
    { limit: 1.5, windowMs: 10 },
    { limit: "1", windowMs: 10 },
    { limit: 1, windowMs: 0 },
    { limit: 1, windowMs: -5 },
    { limit: 1, windowMs: 2.5 },
    { limit: 1, windowMs: Infinity },
  ]) {
    assert.throws(() => new SlidingWindow(bad), RangeError, JSON.stringify(bad));
  }
  const window = new SlidingWindow({ limit: 1, windowMs: 10 });
  for (const bad of [NaN, Infinity, -Infinity, "10", null]) {
    assert.throws(() => window.peek(bad), TypeError, "peek " + String(bad));
    assert.throws(() => window.consume(bad), TypeError, "consume " + String(bad));
  }
});

check("RateLimiter keeps independent windows per key", () => {
  const limiter = new RateLimiter({ limit: 2, windowMs: 1000 });
  assert.deepEqual(limiter.consume("a", 0), { allowed: true, remaining: 1, retryAfterMs: 0 });
  assert.deepEqual(limiter.consume("b", 0), { allowed: true, remaining: 1, retryAfterMs: 0 });
  assert.deepEqual(limiter.consume("a", 10), { allowed: true, remaining: 0, retryAfterMs: 0 });
  assert.deepEqual(limiter.peek("b", 20), { allowed: true, remaining: 1, retryAfterMs: 0 });
  assert.deepEqual(limiter.peek("c", 20), { allowed: true, remaining: 2, retryAfterMs: 0 });
  assert.equal(limiter.keyCount, 2);
  assert.deepEqual(limiter.consume("a", 30), { allowed: false, remaining: 0, retryAfterMs: 970 });
  assert.deepEqual(limiter.consume("b", 40), { allowed: true, remaining: 0, retryAfterMs: 0 });
  assert.equal(limiter.limit, 2);
  assert.equal(limiter.windowMs, 1000);
});

check("RateLimiter reset removes a single key and reports existence", () => {
  const limiter = new RateLimiter({ limit: 2, windowMs: 1000 });
  limiter.consume("a", 0);
  limiter.consume("b", 0);
  assert.equal(limiter.reset("a"), true);
  assert.equal(limiter.keyCount, 1);
  assert.equal(limiter.reset("a"), false);
  assert.deepEqual(limiter.peek("a", 50), { allowed: true, remaining: 2, retryAfterMs: 0 });
  assert.deepEqual(limiter.consume("a", 50), { allowed: true, remaining: 1, retryAfterMs: 0 });
  assert.equal(limiter.peek("b", 50).remaining, 1);
});

check("RateLimiter evicts the least recently used key at maxKeys", () => {
  const limiter = new RateLimiter({ limit: 5, windowMs: 1000, maxKeys: 2 });
  limiter.consume("a", 0);
  limiter.consume("b", 0);
  assert.deepEqual(limiter.peek("z", 5), { allowed: true, remaining: 5, retryAfterMs: 0 });
  assert.equal(limiter.keyCount, 2);
  limiter.peek("a", 10);
  limiter.consume("c", 20);
  assert.equal(limiter.keyCount, 2);
  assert.equal(limiter.maxKeys, 2);
  assert.deepEqual(limiter.peek("b", 30), { allowed: true, remaining: 5, retryAfterMs: 0 });
  assert.deepEqual(limiter.peek("a", 30), { allowed: true, remaining: 4, retryAfterMs: 0 });
  assert.deepEqual(limiter.peek("c", 30), { allowed: true, remaining: 4, retryAfterMs: 0 });
  assert.equal(limiter.keyCount, 2);
});

check("RateLimiter validates constructor options and keys", () => {
  for (const bad of [
    { limit: 0, windowMs: 10 },
    { limit: 1, windowMs: -1 },
    { limit: 1.5, windowMs: 10 },
    { limit: 1, windowMs: 10, maxKeys: 0 },
    { limit: 1, windowMs: 10, maxKeys: 2.5 },
    { limit: 1, windowMs: 10, maxKeys: "2" },
  ]) {
    assert.throws(() => new RateLimiter(bad), RangeError, JSON.stringify(bad));
  }
  const limiter = new RateLimiter({ limit: 1, windowMs: 10 });
  assert.equal(limiter.maxKeys, 1000);
  for (const bad of ["", null, undefined, 7, {}]) {
    assert.throws(() => limiter.consume(bad, 0), TypeError, "consume " + String(bad));
    assert.throws(() => limiter.peek(bad, 0), TypeError, "peek " + String(bad));
    assert.throws(() => limiter.reset(bad), TypeError, "reset " + String(bad));
  }
});

check("handleRequest returns 400 for missing or blank API keys without touching the limiter", () => {
  const limiter = new RateLimiter({ limit: 2, windowMs: 1000 });
  for (const headers of [{}, { "x-api-key": "" }, { "X-API-Key": "   " }, { "X-Api-Key": null }]) {
    const response = handleRequest(limiter, { method: "POST", path: "/submit", headers }, 0);
    assert.equal(response.status, 400);
    assert.deepEqual(response.headers, { "content-type": "application/json" });
    assert.deepEqual(response.body, { error: "missing api key" });
  }
  assert.equal(limiter.keyCount, 0);
});

check("handleRequest serves quota and submit with case-insensitive headers", () => {
  const limiter = new RateLimiter({ limit: 2, windowMs: 2000 });
  const quota = handleRequest(limiter, { method: "GET", path: "/quota", headers: { "X-API-Key": "  alpha  " } }, 0);
  assert.equal(quota.status, 200);
  assert.deepEqual(quota.body, { allowed: true, limit: 2, remaining: 2 });
  assert.deepEqual(quota.headers, {
    "content-type": "application/json",
    "x-ratelimit-limit": "2",
    "x-ratelimit-remaining": "2",
  });
  assert.equal(limiter.keyCount, 0);

  const first = handleRequest(limiter, { method: "post", path: "/submit", headers: { "x-api-key": "alpha" } }, 100);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { accepted: true, limit: 2, remaining: 1 });
  assert.equal(first.headers["content-type"], "application/json");
  assert.equal(first.headers["x-ratelimit-limit"], "2");
  assert.equal(first.headers["x-ratelimit-remaining"], "1");
  assert.equal(first.headers["retry-after"], undefined);
  assert.equal(limiter.keyCount, 1);

  const quotaAfter = handleRequest(limiter, { method: "Get", path: "/quota", headers: { "X-API-KEY": "alpha" } }, 100);
  assert.equal(quotaAfter.status, 200);
  assert.deepEqual(quotaAfter.body, { allowed: true, limit: 2, remaining: 1 });

  const second = handleRequest(limiter, { method: "POST", path: "/submit", headers: { "x-api-key": "alpha" } }, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, { accepted: true, limit: 2, remaining: 0 });

  const denied = handleRequest(limiter, { method: "POST", path: "/submit", headers: { "x-api-key": "alpha" } }, 600);
  assert.equal(denied.status, 429);
  assert.deepEqual(denied.body, { accepted: false, limit: 2, remaining: 0, retryAfterMs: 1500 });
  assert.deepEqual(denied.headers, {
    "content-type": "application/json",
    "x-ratelimit-limit": "2",
    "x-ratelimit-remaining": "0",
    "retry-after": "2",
  });

  const quotaLater = handleRequest(limiter, { method: "GET", path: "/quota", headers: { "x-api-key": "alpha" } }, 2100);
  assert.deepEqual(quotaLater.body, { allowed: true, limit: 2, remaining: 1 });
  const quotaAt2200 = handleRequest(limiter, { method: "GET", path: "/quota", headers: { "x-api-key": "alpha" } }, 2200);
  assert.deepEqual(quotaAt2200.body, { allowed: true, limit: 2, remaining: 2 });
});

check("handleRequest rounds Retry-After seconds up", () => {
  const limiter = new RateLimiter({ limit: 1, windowMs: 2500 });
  const hdrs = { "x-api-key": "k" };
  assert.equal(handleRequest(limiter, { method: "POST", path: "/submit", headers: hdrs }, 0).status, 200);
  const denied = handleRequest(limiter, { method: "POST", path: "/submit", headers: hdrs }, 1000);
  assert.equal(denied.status, 429);
  assert.equal(denied.body.retryAfterMs, 1500);
  assert.equal(denied.headers["retry-after"], "2");
  const almost = handleRequest(limiter, { method: "POST", path: "/submit", headers: hdrs }, 2499);
  assert.equal(almost.status, 429);
  assert.equal(almost.body.retryAfterMs, 1);
  assert.equal(almost.headers["retry-after"], "1");
  assert.equal(handleRequest(limiter, { method: "POST", path: "/submit", headers: hdrs }, 2500).status, 200);
});

check("handleRequest returns 404 for unmatched routes after key validation", () => {
  const limiter = new RateLimiter({ limit: 1, windowMs: 1000 });
  const missing = handleRequest(limiter, { method: "POST", path: "/nope", headers: {} }, 0);
  assert.equal(missing.status, 400);
  assert.deepEqual(missing.headers, { "content-type": "application/json" });
  for (const request of [
    { method: "GET", path: "/submit", headers: { "x-api-key": "k" } },
    { method: "POST", path: "/quota", headers: { "x-api-key": "k" } },
    { method: "DELETE", path: "/quota", headers: { "x-api-key": "k" } },
    { method: "GET", path: "/unknown", headers: { "x-api-key": "k" } },
  ]) {
    const response = handleRequest(limiter, request, 0);
    assert.equal(response.status, 404);
    assert.deepEqual(response.headers, { "content-type": "application/json" });
    assert.deepEqual(response.body, { error: "not found" });
  }
  assert.equal(limiter.keyCount, 0);
});

const failures = results.filter((result) => !result.ok);
writeFileSync("hidden-result.json", JSON.stringify({
  passed: results.length - failures.length,
  total: results.length,
  failures,
}, null, 2) + "\n");
if (failures.length > 0) {
  for (const failure of failures) console.error("FAIL " + failure.name + ": " + failure.error);
  process.exit(1);
}
console.log("HIDDEN_CHECK_PASS " + results.length + "/" + results.length);
`;

// ---------------------------------------------------------------------------
// Fixture 3: task-scheduler
// ---------------------------------------------------------------------------

const SCHEDULER_README = String.raw`# task-scheduler

Zero-dependency ESM dependency graph and async task runner.

## validateTasks(tasks)

- tasks must be an array, otherwise throw TypeError.
- Each entry must be an object. Entries are normalized to { id, deps, run, retries } without mutating
  the input. All definition errors throw RangeError:
  - id must be a non-empty string without leading or trailing whitespace, and unique across tasks.
  - deps defaults to []. It must be an array of non-empty dependency id strings without leading or
    trailing whitespace. Duplicate dependency entries are removed while keeping first occurrence.
  - A task cannot depend on itself.
  - An unknown dependency (an id not defined by any task) is rejected.
  - run must be a function.
  - retries defaults to 0 and must be a non-negative integer (the number of retries after the first
    attempt).

## topologicalOrder(tasks)

Validates tasks with validateTasks and returns an array of all task ids in dependency order.
Whenever several tasks are ready, the lexicographically smallest id (code-unit comparison) is
chosen next. Throws RangeError for validation errors and for dependency cycles; the cycle error
message contains the word "cycle". Empty task lists return [].

## runTasks(tasks, options)

options = { concurrency = 4, failFast = false }. concurrency must be a positive integer and failFast
must be a boolean, otherwise throw RangeError. tasks are validated as above.

Each task run is called as run({ id, results }) and may return a value or a promise. results is a Map
containing the values of tasks that have completed successfully so far (a task's dependencies are
always present when it runs). A task starts only after all of its dependencies finished with status
"done". If any dependency ends with status "failed" or "skipped", the task is not started and gets
status "skipped".

A task is attempted once plus retries times. It succeeds if any attempt returns or resolves;
otherwise it fails with the error message from the last attempt (Error.message, or String(error)
for non-Error throws). At most concurrency tasks run at the same time. When failFast is true, the
first final failure prevents any further tasks from starting (tasks already running finish); all
remaining unfinished tasks end up "skipped".

Resolves to { ok, outcomes, results }:

- results is a Map of id -> value for tasks with status "done".
- outcomes is an array with one entry per task, in topologicalOrder(tasks) order:
  - done: { id, status: "done", attempts, value }
  - failed: { id, status: "failed", attempts, error }
  - skipped: { id, status: "skipped", attempts: 0 }
- ok is true only when every outcome has status "done".

If tasks is empty: { ok: true, outcomes: [], results: Map }.

## Tests

Run node tests/run.mjs.
`;

const SCHEDULER_PACKAGE = PACKAGE_JSON.replace('"scripts"', '"name": "task-scheduler",\n  "scripts"');

const SCHEDULER_INITIAL = {
  "package.json": SCHEDULER_PACKAGE,
  "README.md": SCHEDULER_README,
  "src/index.mjs": String.raw`export { validateTasks } from "./validate.mjs";
export { topologicalOrder } from "./graph.mjs";
export { runTasks } from "./scheduler.mjs";
`,
  "src/validate.mjs": String.raw`// Task validation. This starter implementation is incomplete.
export function validateTasks(tasks) {
  if (!Array.isArray(tasks)) throw new TypeError("tasks must be an array");
  return tasks.map((task) => ({
    id: task.id,
    deps: Array.isArray(task.deps) ? task.deps : [],
    run: task.run,
    retries: task.retries ?? 0,
  }));
}
`,
  "src/graph.mjs": String.raw`// Dependency ordering. This starter implementation is incomplete.
import { validateTasks } from "./validate.mjs";

export function topologicalOrder(tasks) {
  const normalized = validateTasks(tasks);
  const done = new Set();
  const order = [];
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const task of normalized) {
      if (done.has(task.id)) continue;
      const known = new Set(normalized.map((item) => item.id));
      if (task.deps.every((dep) => done.has(dep) || !known.has(dep))) {
        done.add(task.id);
        order.push(task.id);
        progressed = true;
      }
    }
  }
  return order;
}
`,
  "src/scheduler.mjs": String.raw`// Task runner. This starter implementation is incomplete.
import { topologicalOrder } from "./graph.mjs";

export async function runTasks(tasks, options = {}) {
  const { concurrency = 4, failFast = false } = options ?? {};
  void concurrency;
  void failFast;
  const order = topologicalOrder(tasks);
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const outcomes = [];
  const results = new Map();
  let failed = false;
  for (const id of order) {
    const task = byId.get(id);
    if (failed) {
      outcomes.push({ id, status: "skipped", attempts: 0 });
      continue;
    }
    let value;
    let ok = true;
    let error;
    try {
      value = await task.run({ id, results });
    } catch (caught) {
      ok = false;
      error = caught instanceof Error ? caught.message : String(caught);
    }
    if (ok) {
      results.set(id, value);
      outcomes.push({ id, status: "done", attempts: 1, value });
    } else {
      failed = true;
      outcomes.push({ id, status: "failed", attempts: 1, error });
    }
  }
  return { ok: outcomes.every((outcome) => outcome.status === "done"), outcomes, results };
}
`,
  "tests/run.mjs": String.raw`import assert from "node:assert/strict";
import { validateTasks, topologicalOrder, runTasks } from "../src/index.mjs";

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("ok - " + name);
  } catch (error) {
    failed += 1;
    console.error("not ok - " + name);
    console.error(error && error.stack ? error.stack : String(error));
  }
}

await test("validateTasks normalizes defaults and deduplicates deps", () => {
  const run = async () => 1;
  const input = [{ id: "a", deps: ["b", "b"], run, retries: 2 }, { id: "b", run }];
  const normalized = validateTasks(input);
  assert.deepEqual(normalized, [
    { id: "a", deps: ["b"], run, retries: 2 },
    { id: "b", deps: [], run, retries: 0 },
  ]);
  assert.deepEqual(input[0].deps, ["b", "b"]);
});

await test("validateTasks rejects invalid definitions", () => {
  const run = () => {};
  assert.throws(() => validateTasks("nope"), TypeError);
  for (const bad of [
    [{ id: "", run }],
    [{ id: " a", run }],
    [{ id: "a", run }, { id: "a", run }],
    [{ id: "a", deps: "b", run }],
    [{ id: "a", deps: ["a"], run }],
    [{ id: "a", deps: ["missing"], run }],
    [{ id: "a", run: "nope" }],
    [{ id: "a", run, retries: -1 }],
    [{ id: "a", run, retries: 1.5 }],
  ]) {
    assert.throws(() => validateTasks(bad), RangeError, JSON.stringify(bad));
  }
});

await test("topologicalOrder picks the lexicographically smallest ready task", () => {
  const run = () => {};
  const tasks = [
    { id: "deploy", deps: ["build", "test"], run },
    { id: "test", deps: ["build"], run },
    { id: "build", run },
    { id: "lint", run },
  ];
  assert.deepEqual(topologicalOrder(tasks), ["build", "lint", "test", "deploy"]);
  assert.deepEqual(topologicalOrder([]), []);
});

await test("topologicalOrder rejects cycles and unknown dependencies", () => {
  const run = () => {};
  assert.throws(() => topologicalOrder([{ id: "a", deps: ["b"], run }, { id: "b", deps: ["a"], run }]), RangeError);
  assert.throws(() => topologicalOrder([{ id: "a", deps: ["b"], run }]), RangeError);
});

await test("runTasks executes dependencies and passes results", async () => {
  const tasks = [
    { id: "c", deps: ["a", "b"], run: ({ results }) => results.get("a") + results.get("b") },
    { id: "a", run: async () => 10 },
    { id: "b", deps: ["a"], run: ({ results }) => results.get("a") * 2 },
  ];
  const result = await runTasks(tasks);
  assert.equal(result.ok, true);
  assert.deepEqual(result.outcomes, [
    { id: "a", status: "done", attempts: 1, value: 10 },
    { id: "b", status: "done", attempts: 1, value: 20 },
    { id: "c", status: "done", attempts: 1, value: 30 },
  ]);
  assert.equal(result.results.get("c"), 30);
});

await test("runTasks skips dependents of failures but runs independent tasks", async () => {
  const called = [];
  const tasks = [
    { id: "a", run: () => { called.push("a"); throw new Error("boom"); } },
    { id: "b", deps: ["a"], run: () => { called.push("b"); } },
    { id: "c", run: () => { called.push("c"); return "c"; } },
  ];
  const result = await runTasks(tasks);
  assert.equal(result.ok, false);
  assert.deepEqual(result.outcomes, [
    { id: "a", status: "failed", attempts: 1, error: "boom" },
    { id: "b", status: "skipped", attempts: 0 },
    { id: "c", status: "done", attempts: 1, value: "c" },
  ]);
  assert.deepEqual(called, ["a", "c"]);
  assert.equal(result.results.size, 1);
  assert.equal(result.results.has("a"), false);
});

await test("runTasks retries failed attempts", async () => {
  let calls = 0;
  const tasks = [{
    id: "flaky",
    retries: 2,
    run: async () => {
      calls += 1;
      if (calls < 3) throw new Error("try " + calls);
      return "ok";
    },
  }];
  const result = await runTasks(tasks);
  assert.equal(result.ok, true);
  assert.deepEqual(result.outcomes, [{ id: "flaky", status: "done", attempts: 3, value: "ok" }]);
});

await test("runTasks enforces concurrency and failFast", async () => {
  let active = 0;
  let maxActive = 0;
  const tasks = ["a", "b", "c"].map((id) => ({
    id,
    run: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return id;
    },
  }));
  const result = await runTasks(tasks, { concurrency: 2 });
  assert.equal(result.ok, true);
  assert.equal(maxActive, 2);

  const called = [];
  const fast = await runTasks([
    { id: "a", run: () => { called.push("a"); throw new Error("stop"); } },
    { id: "b", run: () => { called.push("b"); return "b"; } },
  ], { concurrency: 1, failFast: true });
  assert.deepEqual(called, ["a"]);
  assert.deepEqual(fast.outcomes, [
    { id: "a", status: "failed", attempts: 1, error: "stop" },
    { id: "b", status: "skipped", attempts: 0 },
  ]);
});

await test("runTasks validates options and empty input", async () => {
  const empty = await runTasks([]);
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.outcomes, []);
  assert.equal(empty.results.size, 0);
  await assert.rejects(() => runTasks([], { concurrency: 0 }), RangeError);
  await assert.rejects(() => runTasks([], { failFast: "yes" }), RangeError);
});

console.log(passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
`,
};

const SCHEDULER_HIDDEN = String.raw`import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { validateTasks, topologicalOrder, runTasks } from "./src/index.mjs";

const results = [];

async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (error) {
    results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function byId(outcomes) {
  const map = {};
  for (const outcome of outcomes) map[outcome.id] = outcome;
  return map;
}

await check("validateTasks normalizes entries without mutating the input", async () => {
  const runA = async () => "a";
  const runB = async () => "b";
  const deps = ["b", "b"];
  const input = [
    { id: "a", deps, run: runA, retries: 2 },
    { id: "b", run: runB },
  ];
  const normalized = validateTasks(input);
  assert.deepEqual(normalized, [
    { id: "a", deps: ["b"], run: runA, retries: 2 },
    { id: "b", deps: [], run: runB, retries: 0 },
  ]);
  assert.deepEqual(input[0].deps, ["b", "b"]);
  assert.notEqual(normalized[0].deps, deps);
  assert.equal(input[0].retries, 2);
  assert.deepEqual(validateTasks([]), []);
});

await check("validateTasks rejects non-arrays and malformed entries", async () => {
  const run = () => {};
  for (const bad of ["nope", null, undefined, 42, {}]) {
    assert.throws(() => validateTasks(bad), TypeError, JSON.stringify(bad));
  }
  for (const bad of [
    [null],
    [[]],
    ["task"],
    [{ id: "", run }],
    [{ id: "   ", run }],
    [{ id: " a", run }],
    [{ id: "a ", run }],
    [{ id: 7, run }],
    [{ id: "a", run }, { id: "a", run }],
    [{ id: "a", deps: "b", run }],
    [{ id: "a", deps: null, run }],
    [{ id: "a", deps: [1], run }],
    [{ id: "a", deps: [""], run }],
    [{ id: "a", deps: [" b"], run }],
    [{ id: "a", deps: ["a"], run }],
    [{ id: "a", deps: ["missing"], run }],
    [{ id: "a" }],
    [{ id: "a", run: "nope" }],
    [{ id: "a", run, retries: -1 }],
    [{ id: "a", run, retries: 1.5 }],
    [{ id: "a", run, retries: "1" }],
    [{ id: "a", run, retries: null }],
  ]) {
    assert.throws(() => validateTasks(bad), RangeError, JSON.stringify(bad));
  }
});

await check("topologicalOrder orders ready tasks lexicographically", async () => {
  const run = () => {};
  assert.deepEqual(topologicalOrder([]), []);
  assert.deepEqual(
    topologicalOrder([{ id: "z", run }, { id: "a", run }, { id: "m", run }]),
    ["a", "m", "z"],
  );
  const tasks = [
    { id: "deploy", deps: ["build", "test"], run },
    { id: "test", deps: ["build"], run },
    { id: "build", run },
    { id: "lint", run },
    { id: "audit", deps: ["lint"], run },
    { id: "verify", deps: ["audit", "build"], run },
  ];
  assert.deepEqual(topologicalOrder(tasks), ["build", "lint", "audit", "test", "deploy", "verify"]);
});

await check("topologicalOrder rejects cycles and invalid graphs", async () => {
  const run = () => {};
  assert.throws(
    () => topologicalOrder([{ id: "a", deps: ["b"], run }, { id: "b", deps: ["a"], run }]),
    (error) => error instanceof RangeError && /cycle/i.test(error.message),
  );
  assert.throws(
    () => topologicalOrder([
      { id: "d", run },
      { id: "a", deps: ["c"], run },
      { id: "b", deps: ["a"], run },
      { id: "c", deps: ["b"], run },
    ]),
    (error) => error instanceof RangeError && /cycle/i.test(error.message),
  );
  assert.throws(() => topologicalOrder([{ id: "a", deps: ["a"], run }]), RangeError);
  assert.throws(() => topologicalOrder([{ id: "a", deps: ["ghost"], run }]), RangeError);
  assert.throws(() => topologicalOrder([{ id: "a", run: null }]), RangeError);
});

await check("runTasks handles an empty task list", async () => {
  const result = await runTasks([]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.outcomes, []);
  assert.ok(result.results instanceof Map);
  assert.equal(result.results.size, 0);
});

await check("runTasks resolves dependencies and exposes results to dependents", async () => {
  const seen = [];
  const tasks = [
    {
      id: "c",
      deps: ["a", "b"],
      run: async ({ id, results }) => {
        seen.push(id);
        assert.equal(results.get("a"), 10);
        assert.equal(results.get("b"), 20);
        return results.get("a") + results.get("b");
      },
    },
    { id: "a", run: async () => 10 },
    { id: "b", deps: ["a"], run: async ({ results }) => results.get("a") * 2 },
  ];
  const result = await runTasks(tasks, { concurrency: 1 });
  assert.equal(result.ok, true);
  assert.deepEqual(seen, ["c"]);
  assert.deepEqual(result.outcomes, [
    { id: "a", status: "done", attempts: 1, value: 10 },
    { id: "b", status: "done", attempts: 1, value: 20 },
    { id: "c", status: "done", attempts: 1, value: 30 },
  ]);
  assert.ok(result.results instanceof Map);
  assert.equal(result.results.size, 3);
  assert.equal(result.results.get("c"), 30);
});

await check("runTasks propagates failures to dependents transitively", async () => {
  const called = [];
  const tasks = [
    { id: "a", run: async () => { called.push("a"); throw new Error("boom"); } },
    { id: "b", deps: ["a"], run: async () => { called.push("b"); return "b"; } },
    { id: "c", deps: ["b"], run: async () => { called.push("c"); return "c"; } },
    { id: "d", run: async () => { called.push("d"); return "d"; } },
  ];
  const result = await runTasks(tasks, { concurrency: 2 });
  assert.equal(result.ok, false);
  assert.deepEqual(result.outcomes, [
    { id: "a", status: "failed", attempts: 1, error: "boom" },
    { id: "b", status: "skipped", attempts: 0 },
    { id: "c", status: "skipped", attempts: 0 },
    { id: "d", status: "done", attempts: 1, value: "d" },
  ]);
  assert.deepEqual(called.slice().sort(), ["a", "d"]);
  assert.equal(result.results.size, 1);
  assert.equal(result.results.has("a"), false);
  assert.equal(result.results.get("d"), "d");
});

await check("runTasks retries until success or exhaustion", async () => {
  let calls = 0;
  const good = await runTasks([{
    id: "flaky",
    retries: 2,
    run: async () => {
      calls += 1;
      if (calls < 3) throw new Error("try " + calls);
      return "ok";
    },
  }]);
  assert.equal(calls, 3);
  assert.equal(good.ok, true);
  assert.deepEqual(good.outcomes, [{ id: "flaky", status: "done", attempts: 3, value: "ok" }]);

  let badCalls = 0;
  const bad = await runTasks([{
    id: "nope",
    retries: 2,
    run: async () => {
      badCalls += 1;
      throw new Error("fail " + badCalls);
    },
  }]);
  assert.equal(badCalls, 3);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.outcomes, [{ id: "nope", status: "failed", attempts: 3, error: "fail 3" }]);
  assert.equal(bad.results.size, 0);
});

await check("runTasks handles non-Error throws", async () => {
  const result = await runTasks([{ id: "plain", run: () => { throw "plain-string"; } }]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.outcomes, [{ id: "plain", status: "failed", attempts: 1, error: "plain-string" }]);
});

await check("runTasks respects the concurrency limit", async () => {
  let active = 0;
  let maxActive = 0;
  const started = [];
  const gates = [];
  const tasks = ["a", "b", "c", "d", "e"].map((id) => ({
    id,
    run: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      started.push(id);
      const gate = deferred();
      gates.push(gate);
      await gate.promise;
      active -= 1;
      return id;
    },
  }));
  const pending = runTasks(tasks, { concurrency: 2 });
  await delay(0);
  assert.equal(gates.length, 2);
  assert.equal(active, 2);
  assert.equal(maxActive, 2);
  while (started.length < 5) {
    assert.ok(gates.length > 0);
    const gate = gates.shift();
    gate.resolve();
    await delay(0);
    assert.ok(active <= 2);
    assert.ok(maxActive <= 2);
  }
  while (gates.length > 0) {
    gates.shift().resolve();
    await delay(0);
  }
  const result = await pending;
  assert.equal(maxActive, 2);
  assert.equal(active, 0);
  assert.equal(result.ok, true);
  assert.equal(result.results.size, 5);
  assert.deepEqual(result.outcomes, ["a", "b", "c", "d", "e"].map((id) => ({
    id, status: "done", attempts: 1, value: id,
  })));
});

await check("runTasks failFast lets running tasks finish and skips the rest", async () => {
  const called = [];
  const gate = deferred();
  const tasks = [
    { id: "a", run: async () => { called.push("a"); await delay(0); throw new Error("stop"); } },
    { id: "b", run: async () => { called.push("b"); await gate.promise; return "b"; } },
    { id: "c", deps: ["b"], run: async () => { called.push("c"); return "c"; } },
  ];
  const pending = runTasks(tasks, { concurrency: 2, failFast: true });
  await delay(0);
  assert.deepEqual(called.slice().sort(), ["a", "b"]);
  gate.resolve();
  await delay(0);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.deepEqual(result.outcomes, [
    { id: "a", status: "failed", attempts: 1, error: "stop" },
    { id: "b", status: "done", attempts: 1, value: "b" },
    { id: "c", status: "skipped", attempts: 0 },
  ]);
  assert.deepEqual(called.slice().sort(), ["a", "b"]);
  assert.equal(result.results.size, 1);
  assert.equal(result.results.get("b"), "b");
});

await check("runTasks without failFast continues independent tasks after failure", async () => {
  const gate = deferred();
  const called = [];
  const tasks = [
    { id: "a", run: async () => { called.push("a"); throw new Error("bad"); } },
    { id: "b", run: async () => { called.push("b"); await gate.promise; return "b"; } },
    { id: "c", deps: ["a"], run: async () => { called.push("c"); return "c"; } },
    { id: "d", run: async () => { called.push("d"); return "d"; } },
  ];
  const pending = runTasks(tasks, { concurrency: 2 });
  await delay(0);
  gate.resolve();
  const result = await pending;
  const map = byId(result.outcomes);
  assert.equal(map.a.status, "failed");
  assert.equal(map.b.status, "done");
  assert.equal(map.c.status, "skipped");
  assert.equal(map.d.status, "done");
  assert.equal(called.includes("c"), false);
  assert.equal(result.ok, false);
  assert.equal(result.results.size, 2);
  assert.equal(result.results.get("d"), "d");
});

await check("runTasks validates options and task definitions", async () => {
  for (const options of [
    { concurrency: 0 },
    { concurrency: -2 },
    { concurrency: 1.5 },
    { concurrency: "2" },
    { failFast: "yes" },
    { failFast: 1 },
  ]) {
    await assert.rejects(() => runTasks([], options), RangeError, JSON.stringify(options));
  }
  await assert.rejects(() => runTasks([{ id: "a", run: 5 }]), RangeError);
  await assert.rejects(() => runTasks([{ id: "a", deps: ["missing"], run: () => {} }]), RangeError);
  await assert.rejects(
    () => runTasks([{ id: "a", deps: ["b"], run: () => {} }, { id: "b", deps: ["a"], run: () => {} }]),
    (error) => error instanceof RangeError && /cycle/i.test(error.message),
  );
});

const failures = results.filter((result) => !result.ok);
writeFileSync("hidden-result.json", JSON.stringify({
  passed: results.length - failures.length,
  total: results.length,
  failures,
}, null, 2) + "\n");
if (failures.length > 0) {
  for (const failure of failures) console.error("FAIL " + failure.name + ": " + failure.error);
  process.exit(1);
}
console.log("HIDDEN_CHECK_PASS " + results.length + "/" + results.length);
`;

export const fixtures = [
  {
    id: "csv-ledger",
    task: [
      "Fix and complete the zero-dependency CSV ledger and reporting modules in this repository.",
      "The required behavior is documented in README.md and checked by tests/run.mjs.",
      "",
      "Requirements:",
      "- Change only src/csv.mjs, src/ledger.mjs, and src/report.mjs. Do not modify README.md, tests/run.mjs, package.json, src/index.mjs, or any other file.",
      "- Keep the public exports parseCsv, parseLedger, summarizeTransactions, and buildReport with their documented signatures.",
      "- Implement RFC 4180-style quoting (quotes, doubled quotes, embedded commas/newlines), BOM and CRLF handling, strict header/row/date/amount validation, exact integer-cent conversion, last-occurrence deduplication, and the report totals/rounding described in README.md.",
      "- Make node tests/run.mjs pass. You may run it to check your work.",
      "- Do not add dependencies and do not use the network.",
      "",
      "Finish with a short summary of what you changed.",
    ].join("\n"),
    files: CSV_LEDGER_INITIAL,
    expectedFiles: ["src/csv.mjs", "src/ledger.mjs", "src/report.mjs"],
    hiddenTest: CSV_LEDGER_HIDDEN,
  },
  {
    id: "sliding-rate-limiter",
    task: [
      "Fix and complete the sliding-window rate limiter and HTTP adapter modules in this repository.",
      "The required behavior is documented in README.md and checked by tests/run.mjs.",
      "",
      "Requirements:",
      "- Change only src/window.mjs, src/limiter.mjs, and src/http.mjs. Do not modify README.md, tests/run.mjs, package.json, src/index.mjs, or any other file.",
      "- Keep the public exports SlidingWindow, RateLimiter, and handleRequest with their documented signatures.",
      "- Implement exact sliding-window expiry boundaries, per-key windows with LRU eviction and reset, argument validation, case-insensitive request headers, a non-consuming GET /quota route, POST /submit enforcement, and Retry-After rounding as described in README.md.",
      "- Make node tests/run.mjs pass. You may run it to check your work.",
      "- Do not add dependencies and do not use the network.",
      "",
      "Finish with a short summary of what you changed.",
    ].join("\n"),
    files: RATE_LIMITER_INITIAL,
    expectedFiles: ["src/window.mjs", "src/limiter.mjs", "src/http.mjs"],
    hiddenTest: RATE_LIMITER_HIDDEN,
  },
  {
    id: "task-scheduler",
    task: [
      "Fix and complete the dependency graph and async task scheduler modules in this repository.",
      "The required behavior is documented in README.md and checked by tests/run.mjs.",
      "",
      "Requirements:",
      "- Change only src/validate.mjs, src/graph.mjs, and src/scheduler.mjs. Do not modify README.md, tests/run.mjs, package.json, src/index.mjs, or any other file.",
      "- Keep the public exports validateTasks, topologicalOrder, and runTasks with their documented signatures.",
      "- Implement strict task validation and normalization, deterministic lexicographic topological ordering with cycle detection, bounded-concurrency execution, retries, dependency result passing, failure/skip propagation, and failFast behavior as described in README.md.",
      "- Make node tests/run.mjs pass. You may run it to check your work.",
      "- Do not add dependencies and do not use the network.",
      "",
      "Finish with a short summary of what you changed.",
    ].join("\n"),
    files: SCHEDULER_INITIAL,
    expectedFiles: ["src/validate.mjs", "src/graph.mjs", "src/scheduler.mjs"],
    hiddenTest: SCHEDULER_HIDDEN,
  },
];

export default fixtures;