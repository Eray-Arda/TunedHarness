import { parseLedger } from "./ledger.mjs";
const roundAway = (n, d) => { const r = Math.floor((2 * Math.abs(n) + d) / (2 * d)); return n < 0 && r ? -r : r; };
export function summarizeTransactions(transactions) {
  if (!Array.isArray(transactions)) throw new TypeError("transactions must be an array");
  let incomeCents = 0, expenseCents = 0;
  const groups = new Map();
  for (const t of transactions) {
    if (t.amountCents > 0) incomeCents += t.amountCents; else expenseCents += t.amountCents;
    const g = groups.get(t.category) ?? { category: t.category, count: 0, totalCents: 0, averageCents: 0 };
    g.count++;
    g.totalCents += t.amountCents;
    groups.set(t.category, g);
  }
  const categories = [...groups.values()].sort((a, b) => (a.category < b.category ? -1 : a.category > b.category ? 1 : 0));
  for (const g of categories) g.averageCents = roundAway(g.totalCents, g.count);
  return { transactionCount: transactions.length, totalCents: incomeCents + expenseCents, incomeCents, expenseCents, categories };
}
export const buildReport = (text) => summarizeTransactions(parseLedger(text));
