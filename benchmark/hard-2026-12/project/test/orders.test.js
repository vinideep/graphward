import assert from 'node:assert/strict';
import test from 'node:test';
import { handle } from '../src/api/handlers.js';
import { available } from '../src/inventory/stock.js';
import { getOrder, placeOrder } from '../src/orders/orders.js';
import { refundOrder } from '../src/orders/refunds.js';
import { shop } from './support.js';

const order = { tenantId: 't1', customerId: 'c1', lines: [{ sku: 'mug', quantity: 2 }, { sku: 'tea', quantity: 1 }], shipping: 500, idempotencyKey: 'k1' };

test('an order is charged, booked and taken from stock', async () => {
  const ctx = await shop();
  const placed = await placeOrder(ctx, order);
  assert.equal(placed.total, 2500 + 499 + 200 + 500);
  assert.equal(ctx.gateway.charges.length, 1);
  assert.equal(ctx.ledger.balance('t1', 'cash', 'USD'), placed.total);
  assert.equal(await available(ctx, 't1', 'mug'), 98);
});
test('the same key places one order', async () => {
  const ctx = await shop();
  const [a, b] = await Promise.all([placeOrder(ctx, order), placeOrder(ctx, order)]);
  assert.equal(a.orderId, b.orderId);
  assert.equal(ctx.gateway.charges.length, 1);
  await assert.rejects(placeOrder(ctx, { ...order, shipping: 0 }), { code: 'IDEMPOTENCY_CONFLICT' });
});
test('a refund returns the money and the goods', async () => {
  const ctx = await shop();
  const placed = await placeOrder(ctx, order);
  const refund = await refundOrder(ctx, { tenantId: 't1', orderId: placed.orderId, idempotencyKey: 'r1' });
  assert.equal(refund.total, placed.total);
  assert.equal(ctx.ledger.balance('t1', 'cash', 'USD'), 0);
  assert.equal(await available(ctx, 't1', 'mug'), 100);
  assert.equal((await getOrder(ctx, 't1', placed.orderId)).status, 'refunded');
});
test('another tenant sees nothing', async () => {
  const ctx = await shop();
  const placed = await placeOrder(ctx, order);
  await assert.rejects(getOrder(ctx, 't2', placed.orderId), { code: 'NOT_FOUND' });
});
test('a clerk places orders but does not refund them', async () => {
  const ctx = await shop();
  const user = { id: 'u1', tenantId: 't1', role: 'clerk' };
  const { tenantId, ...body } = order;
  const placed = await handle(ctx, { user, route: 'orders.place', body });
  assert.equal(placed.tenantId, tenantId);
  await assert.rejects(handle(ctx, { user, route: 'orders.refund', body: { orderId: placed.orderId, idempotencyKey: 'r1' } }), { code: 'FORBIDDEN' });
});
