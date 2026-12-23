import { getProduct } from '../catalog/products.js';
import { fail } from '../lib/errors.js';

const rowId = (tenantId, sku) => `${tenantId}:${sku}`;
const lockFor = (tenantId, sku) => `stock:${tenantId}:${sku}`;
const reservationLock = (tenantId, orderId) => `reservation:${tenantId}:${orderId}`;

/** Quantities per product; a product listed twice counts once with the total. */
function bySku(lines) {
  const quantities = new Map();
  for (const line of lines) quantities.set(line.sku, (quantities.get(line.sku) ?? 0) + line.quantity);
  return [...quantities].map(([sku, quantity]) => ({ sku, quantity }));
}

const read = async (ctx, tenantId, sku) => (await ctx.store.get('stock', rowId(tenantId, sku))) ?? { tenantId, sku, onHand: 0, reserved: 0 };
const write = (ctx, row) => ctx.store.put('stock', rowId(row.tenantId, row.sku), row);

async function change(ctx, tenantId, lines, apply) {
  for (const { sku, quantity } of lines) {
    const row = await read(ctx, tenantId, sku);
    apply(row, quantity);
    await write(ctx, row);
  }
}

const locked = (ctx, tenantId, orderId, lines, fn) => ctx.locks.withLocks(
  [...(orderId ? [reservationLock(tenantId, orderId)] : []), ...lines.map(line => lockFor(tenantId, line.sku))], fn);

export async function setStock(ctx, { tenantId, sku, onHand, actor }) {
  await locked(ctx, tenantId, undefined, [{ sku }], async () => write(ctx, { ...(await read(ctx, tenantId, sku)), onHand }));
  await ctx.audit.record({ tenantId, actor, action: 'stock.set', subject: sku, details: { onHand } });
}

/**
 * Records a stocktake. `counted` is what is physically on the shelf, which still includes units
 * held for orders that are not paid yet, so it becomes `onHand` as it is. All lines or none.
 */
export async function countStock(ctx, { tenantId, counts, actor }) {
  if (!Array.isArray(counts) || !counts.length || counts.some(line => !Number.isInteger(line?.counted) || line.counted < 0)) fail('BAD_COUNT', 'A count lists products with whole, non-negative numbers');
  if (new Set(counts.map(line => line.sku)).size !== counts.length) fail('BAD_COUNT', 'Count each product once');
  const products = [];
  for (const { sku } of counts) products.push(await getProduct(ctx, tenantId, sku));
  const result = await locked(ctx, tenantId, undefined, counts, async () => {
    const rows = [];
    for (const { sku, counted } of counts) {
      const row = await read(ctx, tenantId, sku);
      if (counted < row.reserved) fail('COUNT_BELOW_RESERVED', `${row.reserved} ${sku} are held for orders`, { sku });
      rows.push(row);
    }
    const changes = [];
    const losses = {};
    for (const [index, { sku, counted: shelf }] of counts.entries()) {
      const counted = shelf + rows[index].reserved;
      const before = rows[index].onHand;
      if (counted === before) continue;
      changes.push({ sku, before, counted, difference: counted - before });
      if (counted < before) {
        const { currency, unitAmount } = products[index];
        losses[currency] = (losses[currency] ?? 0) + (before - counted) * unitAmount;
      }
      await write(ctx, { ...rows[index], onHand: counted });
    }
    return { changes, losses };
  });
  await ctx.audit.record({ tenantId, actor, action: 'stock.counted', subject: 'stocktake', details: result });
  return result;
}

/** Units that can still be promised to a customer. */
export async function available(ctx, tenantId, sku) {
  const row = await read(ctx, tenantId, sku);
  return row.onHand - row.reserved;
}

/** Holds every line for an order, or none of them. */
export async function reserve(ctx, { tenantId, orderId, lines, ttlMs = 15 * 60_000 }) {
  const wanted = bySku(lines);
  await locked(ctx, tenantId, orderId, wanted, async () => {
    for (const { sku, quantity } of wanted) {
      const row = await read(ctx, tenantId, sku);
      if (row.onHand - row.reserved < quantity) fail('OUT_OF_STOCK', `Not enough ${sku}`, { sku });
    }
    await change(ctx, tenantId, wanted, (row, quantity) => { row.reserved += quantity; });
    await ctx.store.put('reservations', rowId(tenantId, orderId), { tenantId, orderId, lines: wanted, status: 'held', expiresAt: ctx.clock.now() + ttlMs });
  });
}

/** Moves a reservation to its next state while its stock is locked. `from` lists the states it may leave. */
async function transition(ctx, tenantId, orderId, from, to, apply, stillApplies = () => true) {
  const known = await ctx.store.get('reservations', rowId(tenantId, orderId));
  if (!known) return false;
  return locked(ctx, tenantId, orderId, known.lines, async () => {
    const current = await ctx.store.get('reservations', rowId(tenantId, orderId));
    if (!from.includes(current.status) || !stillApplies(current)) return false;
    if (apply) await change(ctx, tenantId, current.lines, apply);
    await ctx.store.put('reservations', rowId(tenantId, orderId), { ...current, status: to });
    return true;
  });
}

/** Payment is under way: the reservation no longer expires. */
export async function startPayment(ctx, tenantId, orderId) {
  if (!(await transition(ctx, tenantId, orderId, ['held'], 'paying', undefined, row => row.expiresAt > ctx.clock.now()))) fail('RESERVATION_EXPIRED', `The reservation for ${orderId} is gone`);
}

/** The order is paid: its units leave the shelf. */
export async function confirm(ctx, tenantId, orderId) {
  const done = await transition(ctx, tenantId, orderId, ['held', 'paying'], 'confirmed', (row, quantity) => { row.onHand -= quantity; row.reserved -= quantity; });
  if (!done) fail('RESERVATION_EXPIRED', `The reservation for ${orderId} is gone`);
}

/** Gives the units back. Safe to call again. */
export async function release(ctx, tenantId, orderId) {
  return transition(ctx, tenantId, orderId, ['held', 'paying'], 'released', (row, quantity) => { row.reserved -= quantity; });
}

/** Returned units go back on the shelf. */
export async function restock(ctx, tenantId, lines) {
  const returned = bySku(lines);
  await locked(ctx, tenantId, undefined, returned, () => change(ctx, tenantId, returned, (row, quantity) => { row.onHand += quantity; }));
}

/** Releases reservations nobody paid for in time. Runs every minute. */
export async function sweepExpired(ctx) {
  const expired = row => row.status === 'held' && row.expiresAt <= ctx.clock.now();
  let released = 0;
  for (const row of await ctx.store.list('reservations', expired)) {
    if (await transition(ctx, row.tenantId, row.orderId, ['held'], 'released', (stock, quantity) => { stock.reserved -= quantity; }, expired)) released++;
  }
  return released;
}
