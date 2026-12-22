/**
 * Totals per customer, kept so that the customer list does not replay the whole log. A snapshot
 * holds the state up to an event; reading applies only the events after it.
 */
const rowId = tenantId => `customers:${tenantId}`;

function apply(state, event) {
  const { data } = event;
  if (event.type === 'order.placed') {
    const customer = state.customers[data.customerId] ??= { orders: 0, spent: 0, refunded: 0, lastOrderAt: 0 };
    customer.orders++;
    customer.spent += data.total;
    customer.lastOrderAt = event.at;
    state.orderCustomer[data.orderId] = data.customerId;
  }
  if (event.type === 'order.refunded') state.customers[state.orderCustomer[data.orderId]].refunded += data.total;
}

async function current(ctx, tenantId) {
  const snapshot = await ctx.store.get('snapshots', rowId(tenantId));
  const state = snapshot?.state ?? { customers: {}, orderCustomer: {} };
  let upTo = snapshot?.upTo ?? 0;
  for (const event of ctx.log.read(tenantId, upTo)) {
    apply(state, event);
    upTo = event.sequence;
  }
  return { upTo, state };
}

export async function customerTotals(ctx, tenantId) {
  return (await current(ctx, tenantId)).state.customers;
}

/** Saves the state so far. Runs every night. */
export async function saveSnapshot(ctx, tenantId) {
  await ctx.store.put('snapshots', rowId(tenantId), await current(ctx, tenantId));
}
