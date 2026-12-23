import { percentOf, sum } from '../lib/money.js';
import { periodAt, toDay } from './periods.js';

const cost = state => state.unitAmount * state.quantity;
const share = (amount, days, of) => Math.floor((amount * days * 2 + of) / (of * 2));

export function billSubscription(subscription, through) {
  const { anchor, interval, currency, taxBp = 0 } = subscription;
  const state = new Map(subscription.items.map(({ id, unitAmount, quantity }) => [id, { unitAmount, quantity }]));
  const waiting = new Map();
  const changes = (subscription.changes ?? []).map((change, order) => ({ ...change, order })).sort((a, b) => toDay(a.date) - toDay(b.date) || a.order - b.order);
  let credit = subscription.credit ?? 0;
  const invoices = [];
  for (let index = 0; index <= through; index++) {
    const { start, end } = periodAt(anchor, index, interval);
    const days = toDay(end) - toDay(start);
    for (const [id, next] of waiting) state.set(id, next);
    waiting.clear();
    while (changes.length && toDay(changes[0].date) <= toDay(start)) { const { itemId, unitAmount, quantity } = changes.shift(); state.set(itemId, { unitAmount, quantity }); }
    const lines = [...state].map(([itemId, item]) => ({ itemId, kind: 'full', from: start, to: end, amount: cost(item) }));
    while (changes.length && toDay(changes[0].date) < toDay(end)) {
      const { date, itemId, unitAmount, quantity } = changes.shift();
      if (changes.some(later => later.date === date && later.itemId === itemId)) continue;
      const before = cost(state.get(itemId) ?? { unitAmount: 0, quantity: 0 });
      const next = { unitAmount, quantity };
      waiting.delete(itemId);
      if (cost(next) < before) { waiting.set(itemId, next); continue; }
      state.set(itemId, next);
      if (cost(next) === before) continue;
      const left = toDay(end) - toDay(date);
      lines.push({ itemId, kind: 'credit', from: date, to: end, amount: -share(before, left, days) }, { itemId, kind: 'charge', from: date, to: end, amount: share(cost(next), left, days) });
    }
    const kept = lines.filter(line => line.amount !== 0);
    const subtotal = sum(kept.map(line => line.amount));
    const tax = percentOf(subtotal, taxBp);
    const total = subtotal + tax;
    const creditUsed = Math.min(credit, total);
    credit -= creditUsed;
    invoices.push({ index, start, end, currency, lines: kept, subtotal, tax, total, creditUsed, due: total - creditUsed });
  }
  return invoices;
}
