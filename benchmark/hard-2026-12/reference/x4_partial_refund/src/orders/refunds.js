import { restock as returnToShelf } from '../inventory/stock.js';
import { fail } from '../lib/errors.js';
import { once } from '../lib/idempotency.js';
import { sum } from '../lib/money.js';
import { getOrder } from './orders.js';

/** The part of a line's amount that its first `units` units account for. */
const upTo = (amount, units, quantity) => Math.floor((amount * units) / quantity);

/** Refunds the given units, or everything that is left. */
export async function refundOrder(ctx, { tenantId, orderId, lines, restock = true, idempotencyKey, actor }) {
  return once(ctx, { tenantId, operation: 'order.refund', key: idempotencyKey, request: { orderId, lines, restock: restock ? undefined : false } }, () =>
    ctx.locks.withLocks([`order:${orderId}`], async () => {
      const order = await getOrder(ctx, tenantId, orderId);
      if (order.status === 'refunded') fail('ALREADY_REFUNDED', `Order ${orderId} was refunded`);
      if (lines && (!Array.isArray(lines) || !lines.length)) fail('BAD_REFUND', 'Name at least one product');
      const wanted = new Map();
      for (const { sku, quantity } of lines ?? []) {
        if (!order.lines.some(line => line.sku === sku) || !Number.isInteger(quantity) || quantity < 1) fail('BAD_REFUND', `Cannot refund ${quantity} of ${sku}`);
        wanted.set(sku, (wanted.get(sku) ?? 0) + quantity);
      }
      const refunded = [];
      const after = order.lines.map(line => {
        const before = line.refunded ?? 0;
        const quantity = lines ? wanted.get(line.sku) ?? 0 : line.quantity - before;
        if (before + quantity > line.quantity) fail('REFUND_EXCEEDS_ORDER', `Only ${line.quantity - before} of ${line.sku} left to refund`);
        const part = amount => upTo(amount, before + quantity, line.quantity) - upTo(amount, before, line.quantity);
        if (quantity) refunded.push({ sku: line.sku, category: line.category, quantity, net: part(line.net), tax: part(line.tax) });
        return { ...line, refunded: before + quantity };
      });
      const complete = after.every(line => line.refunded === line.quantity);
      const shipping = complete ? order.shipping : 0;
      const net = sum(refunded.map(line => line.net));
      const tax = sum(refunded.map(line => line.tax));
      const total = net + tax + shipping;
      const refundId = ctx.nextId('ref');
      await ctx.gateway.refund({ reference: refundId, paymentId: order.paymentId, amount: total, currency: order.currency });
      const status = complete ? 'refunded' : 'partially_refunded';
      await ctx.store.put('orders', orderId, { ...order, lines: after, status });
      if (restock) await returnToShelf(ctx, tenantId, refunded);
      await ctx.ledger.post({
        tenantId, reference: refundId, currency: order.currency,
        entries: [{ account: 'cash', amount: -total }, { account: 'revenue', amount: net }, { account: 'tax', amount: tax }, { account: 'shipping', amount: shipping }],
      });
      ctx.log.append(tenantId, 'order.refunded', { refundId, orderId, lines: refunded, shipping, total });
      await ctx.audit.record({ tenantId, actor, action: 'order.refunded', subject: orderId, details: { refundId, total } });
      return { refundId, orderId, total, currency: order.currency, status };
    }));
}
