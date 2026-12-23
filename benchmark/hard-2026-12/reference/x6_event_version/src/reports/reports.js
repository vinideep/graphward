import { sum } from '../lib/money.js';
import { activity } from './activity.js';

const inCurrency = currency => row => row.currency === currency;

/** Net sales per category, after refunds. Shipping is a category of its own. */
export function revenueByCategory(ctx, tenantId, { currency = 'USD', ...range } = {}) {
  const totals = {};
  for (const row of activity(ctx, tenantId, range).filter(inCurrency(currency))) totals[row.category] = (totals[row.category] ?? 0) + row.net;
  return totals;
}

/** Tax owed for a time range, after refunds. */
export function taxReport(ctx, tenantId, { currency = 'USD', ...range } = {}) {
  const rows = activity(ctx, tenantId, range).filter(inCurrency(currency));
  return { currency, taxable: sum(rows.filter(row => row.sku !== null).map(row => row.net)), tax: sum(rows.map(row => row.tax)) };
}

/** What a customer bought and got back, per product, with the amount they paid in the end. */
export function customerStatement(ctx, tenantId, customerId, { currency = 'USD', ...range } = {}) {
  const lines = new Map();
  for (const row of activity(ctx, tenantId, range).filter(inCurrency(currency)).filter(item => item.customerId === customerId)) {
    const key = `${row.orderId}:${row.sku ?? 'shipping'}`;
    const line = lines.get(key) ?? { orderId: row.orderId, sku: row.sku, amount: 0 };
    line.amount += row.net + row.tax;
    lines.set(key, line);
  }
  return { customerId, currency, lines: [...lines.values()], total: sum([...lines.values()].map(line => line.amount)) };
}

/** What each discount code gave away on orders in a time range. Refunds do not change it. */
export function discountReport(ctx, tenantId, { currency = 'USD', from = 0, to = Infinity } = {}) {
  const totals = {};
  for (const { type, at, data } of ctx.log.read(tenantId)) {
    if (type !== 'order.placed' || data.currency !== currency || at < from || at >= to) continue;
    for (const { code, amount } of data.discounts) if (amount) totals[code] = (totals[code] ?? 0) + amount;
  }
  return totals;
}
