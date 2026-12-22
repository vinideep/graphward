/**
 * Totals per customer, kept so that the customer list does not replay the whole log. A snapshot
 * holds the state up to an event; reading applies only the events after it.
 */
const rowId = tenantId => `customers:${tenantId}`;
/** Raised when the state changes shape; a snapshot with another format is ignored and rebuilt. */
const FORMAT = 2;
const add = (amounts, currency, amount) => { if (amount) amounts[currency] = (amounts[currency] ?? 0) + amount; };

function apply(state, event) {
  const { data } = event;
  if (event.type === 'order.placed') {
    const customer = state.customers[data.customerId] ??= { orders: 0, spent: {}, refunded: {}, lastOrderAt: 0 };
    customer.orders++;
    add(customer.spent, data.currency, data.total);
    customer.lastOrderAt = event.at;
    state.orders[data.orderId] = { customerId: data.customerId, currency: data.currency };
  }
  if (event.type === 'order.refunded') {
    const { customerId, currency } = state.orders[data.orderId];
    add(state.customers[customerId].refunded, currency, data.total);
  }
}

async function current(ctx, tenantId) {
  const saved = await ctx.store.get('snapshots', rowId(tenantId));
  const snapshot = saved?.format === FORMAT ? saved : undefined;
  const state = snapshot?.state ?? { customers: {}, orders: {} };
  let upTo = snapshot?.upTo ?? 0;
  for (const event of ctx.log.read(tenantId, upTo)) {
    apply(state, event);
    upTo = event.sequence;
  }
  return { format: FORMAT, upTo, state };
}

export async function customerTotals(ctx, tenantId) {
  return (await current(ctx, tenantId)).state.customers;
}

/** Saves the state so far. Runs every night. */
export async function saveSnapshot(ctx, tenantId) {
  await ctx.store.put('snapshots', rowId(tenantId), await current(ctx, tenantId));
}
