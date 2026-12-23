import { percentOf, sum } from '../lib/money.js';
import { periodAt } from './periods.js';

/**
 * The invoices of a subscription for periods 0 to `through`. `subscription` is
 * `{ anchor, currency, taxBp, items: [{ id, unitAmount, quantity }] }`.
 */
export function billSubscription(subscription, through) {
  const invoices = [];
  for (let index = 0; index <= through; index++) {
    const { start, end } = periodAt(subscription.anchor, index);
    const lines = subscription.items.map(item => ({ itemId: item.id, kind: 'full', from: start, to: end, amount: item.unitAmount * item.quantity }));
    const subtotal = sum(lines.map(line => line.amount));
    const tax = percentOf(subtotal, subscription.taxBp ?? 0);
    invoices.push({ index, start, end, currency: subscription.currency, lines, subtotal, tax, total: subtotal + tax });
  }
  return invoices;
}
