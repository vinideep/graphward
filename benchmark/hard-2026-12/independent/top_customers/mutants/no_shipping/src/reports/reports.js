import { fail } from '../lib/errors.js';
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

/** The customers who paid the most in the end, best first. */
export function topCustomers(ctx, tenantId, { limit = 10, currency = 'USD', ...range } = {}) {
  if (!Number.isInteger(limit) || limit < 1) fail('BAD_LIMIT', 'limit is a positive whole number');
  const orders = new Map();
  for (const row of activity(ctx, tenantId, range).filter(inCurrency(currency)).filter(r => r.sku !== null)) {
    const order = orders.get(row.orderId) ?? { customerId: row.customerId, amount: 0 };
    order.amount += row.net + row.tax;
    orders.set(row.orderId, order);
  }
  const customers = new Map();
  for (const { customerId, amount } of orders.values()) {
    const entry = customers.get(customerId) ?? { customerId, spent: 0, orders: 0 };
    entry.spent += amount;
    if (amount > 0) entry.orders++;
    customers.set(customerId, entry);
  }
  return [...customers.values()]
    .filter(entry => entry.spent > 0)
    .sort((a, b) => b.spent - a.spent || (a.customerId < b.customerId ? -1 : a.customerId > b.customerId ? 1 : 0))
    .slice(0, limit);
}
