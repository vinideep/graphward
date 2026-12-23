import { fail } from '../lib/errors.js';

const rowId = (tenantId, sku) => `${tenantId}:${sku}`;
const lockFor = (tenantId, sku) => `stock:${tenantId}:${sku}`;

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

const locked = (ctx, tenantId, lines, fn) => ctx.locks.withLocks(lines.map(line => lockFor(tenantId, line.sku)), fn);

export async function setStock(ctx, { tenantId, sku, onHand, actor }) {
  await locked(ctx, tenantId, [{ sku }], async () => write(ctx, { ...(await read(ctx, tenantId, sku)), onHand }));
  await ctx.audit.record({ tenantId, actor, action: 'stock.set', subject: sku, details: { onHand } });
}

/** Units that can still be promised to a customer. */
export async function available(ctx, tenantId, sku) {
  const row = await read(ctx, tenantId, sku);
  return row.onHand - row.reserved;
}

/** Holds the lines for an order. */
export async function reserve(ctx, { tenantId, orderId, lines, ttlMs = 15 * 60_000 }) {
  const wanted = bySku(lines);
  for (const line of wanted) {
    if ((await available(ctx, tenantId, line.sku)) < line.quantity) fail('OUT_OF_STOCK', `Not enough ${line.sku}`, { sku: line.sku });
    await locked(ctx, tenantId, [line], () => change(ctx, tenantId, [line], (row, quantity) => { row.reserved += quantity; }));
  }
  await ctx.store.put('reservations', rowId(tenantId, orderId), { tenantId, orderId, lines: wanted, status: 'held', expiresAt: ctx.clock.now() + ttlMs });
}

/** Ends a held reservation and applies the matching change to the stock. */
async function finish(ctx, tenantId, orderId, status, apply) {
  const reservation = await ctx.store.get('reservations', rowId(tenantId, orderId));
  if (reservation?.status !== 'held') return false;
  await locked(ctx, tenantId, reservation.lines, () => change(ctx, tenantId, reservation.lines, apply));
  await ctx.store.put('reservations', rowId(tenantId, orderId), { ...reservation, status });
  return true;
}

/** The order is paid: its units leave the shelf. */
export async function confirm(ctx, tenantId, orderId) {
  const done = await finish(ctx, tenantId, orderId, 'confirmed', (row, quantity) => { row.onHand -= quantity; row.reserved -= quantity; });
  if (!done) fail('RESERVATION_EXPIRED', `The reservation for ${orderId} is gone`);
}

/** Gives the units back. Safe to call again. */
export async function release(ctx, tenantId, orderId) {
  return finish(ctx, tenantId, orderId, 'released', (row, quantity) => { row.reserved -= quantity; });
}

/** Returned units go back on the shelf. */
export async function restock(ctx, tenantId, lines) {
  const returned = bySku(lines);
  await locked(ctx, tenantId, returned, () => change(ctx, tenantId, returned, (row, quantity) => { row.onHand += quantity; }));
}

/** Releases reservations nobody paid for in time. Runs every minute. */
export async function sweepExpired(ctx) {
  const expired = row => row.status === 'held' && row.expiresAt <= ctx.clock.now();
  let released = 0;
  for (const row of await ctx.store.list('reservations', expired)) {
    if (await release(ctx, row.tenantId, row.orderId)) released++;
  }
  return released;
}
