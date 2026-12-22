import { allocate } from '../lib/money.js';

/**
 * A tenant's sales and refunds as signed rows, one per order line plus one for shipping. Sales are
 * positive and refunds negative. Every report is built from these rows.
 */
export function activity(ctx, tenantId, { from = 0, to = Infinity } = {}) {
  const orders = new Map();
  const rows = [];
  for (const event of ctx.log.read(tenantId)) {
    const { data } = event;
    if (event.type === 'order.placed') orders.set(data.orderId, data);
    const order = orders.get(data.orderId);
    const sign = event.type === 'order.placed' ? 1 : -1;
    if (event.at < from || event.at >= to) continue;
    const shared = allocate(-sign * order.discount, order.lines.map(line => line.gross));
    const base = { at: event.at, orderId: order.orderId, customerId: order.customerId, currency: order.currency, kind: sign > 0 ? 'sale' : 'refund' };
    if (sign < 0 && data.lines) {
      for (const line of data.lines) rows.push({ ...base, sku: line.sku, category: line.category, net: -line.net || 0, tax: -line.tax || 0 });
      if (data.shipping) rows.push({ ...base, sku: null, category: 'shipping', net: -data.shipping, tax: 0 });
      continue;
    }
    order.lines.forEach((line, index) => rows.push({ ...base, sku: line.sku, category: line.category, net: sign * line.gross + shared[index], tax: sign * line.tax || 0 }));
    if (order.shipping) rows.push({ ...base, sku: null, category: 'shipping', net: sign * order.shipping, tax: 0 });
  }
  return rows;
}
