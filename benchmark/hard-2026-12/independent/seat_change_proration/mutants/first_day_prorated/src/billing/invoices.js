import { fail } from '../lib/errors.js';
import { percentOf, sum } from '../lib/money.js';
import { periodAt, toDay } from './periods.js';

/** amount × days / periodDays, to a whole minor unit; halves go away from zero. */
function prorate(amount, days, periodDays) {
  const magnitude = Math.floor((2 * Math.abs(amount) * days + periodDays) / (2 * periodDays));
  return amount < 0 ? -magnitude || 0 : magnitude;
}

/**
 * The invoices of a subscription for periods 0 to `through`. `subscription` is
 * `{ anchor, currency, taxBp, items: [{ id, unitAmount, quantity }], changes: [{ itemId, quantity, on }] }`.
 * A period is billed in advance; a change during a period is prorated on the next invoice.
 */
export function billSubscription(subscription, through) {
  const itemIds = new Set(subscription.items.map(item => item.id));
  const anchorDay = toDay(subscription.anchor);
  const changes = (subscription.changes ?? []).map(change => {
    if (!itemIds.has(change.itemId)) fail('BAD_CHANGE', `No item ${change.itemId} on this subscription`);
    if (!(toDay(change.on) >= anchorDay)) fail('BAD_CHANGE', `A change on ${change.on} is before the anchor`);
    return { ...change, day: toDay(change.on) };
  }).sort((a, b) => a.day - b.day);
  const quantityOn = (item, day) => changes
    .filter(change => change.itemId === item.id && change.day <= day)
    .reduce((_, change) => change.quantity, item.quantity);

  const invoices = [];
  let carried = [];
  for (let index = 0; index <= through; index++) {
    const { start, end } = periodAt(subscription.anchor, index);
    const startDay = toDay(start);
    const endDay = toDay(end);
    const lines = [];
    for (const item of subscription.items) {
      const quantity = quantityOn(item, startDay - 1);
      if (quantity !== 0) lines.push({ itemId: item.id, kind: 'full', from: start, to: end, amount: item.unitAmount * quantity });
    }
    lines.push(...carried);
    carried = [];
    for (const item of subscription.items) {
      let quantity = quantityOn(item, startDay - 1);
      for (const change of changes.filter(c => c.itemId === item.id && c.day >= startDay && c.day < endDay)) {
        const days = endDay - change.day;
        carried.push({ itemId: item.id, kind: 'credit', from: change.on, to: end, amount: prorate(-item.unitAmount * quantity, days, endDay - startDay) });
        carried.push({ itemId: item.id, kind: 'charge', from: change.on, to: end, amount: prorate(item.unitAmount * change.quantity, days, endDay - startDay) });
        quantity = change.quantity;
      }
    }
    const subtotal = sum(lines.map(line => line.amount));
    const tax = percentOf(subtotal, subscription.taxBp ?? 0);
    invoices.push({ index, start, end, currency: subscription.currency, lines, subtotal, tax, total: subtotal + tax });
  }
  return invoices;
}
