import { restock } from '../inventory/stock.js';
import { fail } from '../lib/errors.js';
import { once } from '../lib/idempotency.js';
import { sum } from '../lib/money.js';
import { getOrder } from './orders.js';

/** Refunds a whole order: money back to the customer, goods back on the shelf. */
export async function refundOrder(ctx, { tenantId, orderId, idempotencyKey, actor }) {
  return once(ctx, { tenantId, operation: 'order.refund', key: idempotencyKey, request: { orderId } }, () =>
    ctx.locks.withLocks([`order:${orderId}`], async () => {
      const order = await getOrder(ctx, tenantId, orderId);
      if (order.status !== 'placed') fail('ALREADY_REFUNDED', `Order ${orderId} was refunded`);
      const refundId = ctx.nextId('ref');
      await ctx.gateway.refund({ reference: refundId, paymentId: order.paymentId, amount: order.total, currency: order.currency });
      await ctx.store.put('orders', orderId, { ...order, status: 'refunded' });
      await restock(ctx, tenantId, order.lines);
      await ctx.ledger.post({
        tenantId, reference: refundId, currency: order.currency,
        entries: [
          { account: 'cash', amount: -order.total },
          { account: 'revenue', amount: sum(order.lines.map(line => line.net)) },
          { account: 'tax', amount: order.tax },
          { account: 'shipping', amount: order.shipping },
        ],
      });
      ctx.log.append(tenantId, 'order.refunded', { refundId, orderId, total: order.total });
      await ctx.audit.record({ tenantId, actor, action: 'order.refunded', subject: orderId, details: { refundId, total: order.total } });
      return { refundId, orderId, total: order.total, currency: order.currency };
    }));
}
