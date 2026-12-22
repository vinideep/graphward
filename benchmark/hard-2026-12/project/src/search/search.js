import { compileFilter } from './filter.js';

/** A tenant's orders that match a filter, newest first. */
export async function searchOrders(ctx, tenantId, filter) {
  const matches = compileFilter(filter);
  const orders = await ctx.store.list('orders', order => order.tenantId === tenantId && matches(order));
  return orders.sort((a, b) => b.placedAt - a.placedAt || (a.orderId < b.orderId ? 1 : -1));
}
