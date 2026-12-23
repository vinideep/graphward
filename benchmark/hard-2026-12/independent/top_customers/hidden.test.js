import assert from 'node:assert/strict';
import test from 'node:test';
import { handle } from '../src/api/handlers.js';
import { addProduct } from '../src/catalog/products.js';
import { setStock } from '../src/inventory/stock.js';
import { fakeClock } from '../src/lib/clock.js';
import { placeOrder } from '../src/orders/orders.js';
import { refundOrder } from '../src/orders/refunds.js';
import { topCustomers } from '../src/reports/reports.js';
import { shop } from './support.js';

const DAY = 86400000;
let keys = 0;
const buy = (ctx, customerId, sku, quantity, extra = {}, tenantId = 't1') =>
  placeOrder(ctx, { tenantId, customerId, lines: [{ sku, quantity }], idempotencyKey: `k${++keys}`, ...extra });
const refund = (ctx, order, tenantId = 't1') => refundOrder(ctx, { tenantId, orderId: order.orderId, idempotencyKey: `r${++keys}` });
const ids = list => list.map(entry => entry.customerId);
const viewer = { id: 'u', tenantId: 't1', role: 'viewer' };

test('customers are listed from the one who spent most', async () => {
  const ctx = await shop();
  await buy(ctx, 'low', 'tea', 1);
  await buy(ctx, 'high', 'tea', 5);
  await buy(ctx, 'mid', 'tea', 3);
  assert.deepEqual(ids(topCustomers(ctx, 't1')), ['high', 'mid', 'low']);
});
test('spent includes the tax of the order', async () => {
  const ctx = await shop();
  const order = await buy(ctx, 'a', 'mug', 2);
  assert.equal(order.tax > 0, true);
  assert.deepEqual(topCustomers(ctx, 't1'), [{ customerId: 'a', spent: order.total, orders: 1 }]);
});
test('spent includes the shipping of the order', async () => {
  const ctx = await shop();
  const order = await buy(ctx, 'a', 'tea', 1, { shipping: 700 });
  assert.equal(topCustomers(ctx, 't1')[0].spent, order.total);
  assert.equal(order.total, 499 + 700);
});
test('spent has the refunds taken off', async () => {
  const ctx = await shop();
  const kept = await buy(ctx, 'a', 'tea', 2);
  const back = await buy(ctx, 'a', 'mug', 1, { shipping: 100 });
  await refund(ctx, back);
  assert.equal(topCustomers(ctx, 't1')[0].spent, kept.total);
});
test('a customer who got everything refunded is not listed', async () => {
  const ctx = await shop();
  const gone = await buy(ctx, 'gone', 'tea', 9);
  await buy(ctx, 'here', 'tea', 1);
  await refund(ctx, gone);
  assert.deepEqual(ids(topCustomers(ctx, 't1')), ['here']);
});
test('a customer with nothing left does not fill a place under the limit', async () => {
  const ctx = await shop();
  const gone = await buy(ctx, 'big', 'tea', 9);
  await buy(ctx, 'b', 'tea', 2);
  await buy(ctx, 'c', 'tea', 1);
  await refund(ctx, gone);
  assert.deepEqual(ids(topCustomers(ctx, 't1', { limit: 2 })), ['b', 'c']);
});
test('equal spending is ordered by customer id', async () => {
  const ctx = await shop();
  await buy(ctx, 'zed', 'tea', 2);
  await buy(ctx, 'bob', 'tea', 2);
  await buy(ctx, 'max', 'tea', 2);
  assert.deepEqual(ids(topCustomers(ctx, 't1')), ['bob', 'max', 'zed']);
});
test('orders counts the orders the customer made', async () => {
  const ctx = await shop();
  await buy(ctx, 'a', 'tea', 1);
  await buy(ctx, 'a', 'pen', 1);
  await buy(ctx, 'a', 'mug', 1);
  assert.equal(topCustomers(ctx, 't1')[0].orders, 3);
});
test('a refunded order is not counted in orders', async () => {
  const ctx = await shop();
  await buy(ctx, 'a', 'tea', 1);
  const back = await buy(ctx, 'a', 'tea', 2);
  await refund(ctx, back);
  assert.equal(topCustomers(ctx, 't1')[0].orders, 1);
});
test('a refund inside the range of an older order lists nobody for it', async () => {
  const clock = fakeClock();
  const ctx = await shop({ clock });
  const start = clock.now();
  const old = await buy(ctx, 'old', 'tea', 4);
  await clock.advance(DAY);
  await refund(ctx, old);
  await buy(ctx, 'new', 'tea', 1);
  const list = topCustomers(ctx, 't1', { from: start + DAY });
  assert.deepEqual(ids(list), ['new']);
  assert.equal(list[0].orders, 1);
});
test('from and to limit the orders that count', async () => {
  const clock = fakeClock();
  const ctx = await shop({ clock });
  const start = clock.now();
  await buy(ctx, 'first', 'tea', 1);
  await clock.advance(DAY);
  await buy(ctx, 'second', 'tea', 1);
  assert.deepEqual(ids(topCustomers(ctx, 't1', { from: start, to: start + DAY })), ['first']);
});
test('without a limit the list stops at ten customers', async () => {
  const ctx = await shop();
  for (let n = 1; n <= 12; n++) await buy(ctx, `c${String(n).padStart(2, '0')}`, 'tea', n);
  const list = topCustomers(ctx, 't1');
  assert.equal(list.length, 10);
  assert.equal(list[0].customerId, 'c12');
});
test('a limit of 1 gives only the best customer', async () => {
  const ctx = await shop();
  await buy(ctx, 'a', 'tea', 1);
  await buy(ctx, 'b', 'tea', 2);
  assert.deepEqual(ids(topCustomers(ctx, 't1', { limit: 1 })), ['b']);
});
test('a limit that is not a positive whole number is a BAD_LIMIT', async () => {
  const ctx = await shop();
  for (const limit of [0, -1, 2.5, '3', NaN, null]) {
    assert.throws(() => topCustomers(ctx, 't1', { limit }), { code: 'BAD_LIMIT' }, `limit ${String(limit)}`);
  }
});
test('the route gives a viewer the list and uses the limit', async () => {
  const ctx = await shop();
  await buy(ctx, 'a', 'tea', 1);
  const big = await buy(ctx, 'b', 'tea', 2);
  const list = await handle(ctx, { user: viewer, route: 'reports.topCustomers', body: { limit: 1 } });
  assert.deepEqual(list, [{ customerId: 'b', spent: big.total, orders: 1 }]);
});
test('the route is closed to a clerk', async () => {
  const ctx = await shop();
  await assert.rejects(handle(ctx, { user: { id: 'u', tenantId: 't1', role: 'clerk' }, route: 'reports.topCustomers', body: {} }), { code: 'FORBIDDEN' });
});
test('the route shows only the tenant of the user', async () => {
  const ctx = await shop();
  await addProduct(ctx, { tenantId: 't2', sku: 'tea', unitAmount: 499 });
  await setStock(ctx, { tenantId: 't2', sku: 'tea', onHand: 10 });
  await buy(ctx, 'mine', 'tea', 1);
  await buy(ctx, 'theirs', 'tea', 5, {}, 't2');
  const list = await handle(ctx, { user: viewer, route: 'reports.topCustomers', body: {} });
  assert.deepEqual(ids(list), ['mine']);
});
