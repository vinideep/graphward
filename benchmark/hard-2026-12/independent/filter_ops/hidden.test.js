import assert from 'node:assert/strict';
import test from 'node:test';
import { handle } from '../src/api/handlers.js';
import { placeOrder } from '../src/orders/orders.js';
import { refundOrder } from '../src/orders/refunds.js';
import { searchOrders } from '../src/search/search.js';
import { compileFilter } from '../src/search/filter.js';
import { shop } from './support.js';

test('OR matches a row that fits either side', () => {
  const m = compileFilter("status = 'a' OR status = 'b'");
  assert.equal(m({ status: 'a' }), true);
  assert.equal(m({ status: 'b' }), true);
  assert.equal(m({ status: 'c' }), false);
});
test('a lowercase or works too', () => {
  const m = compileFilter("status = 'a' or total = 5");
  assert.equal(m({ status: 'x', total: 5 }), true);
});
test('!= leaves out equal rows and keeps different ones', () => {
  const m = compileFilter("status != 'refunded'");
  assert.equal(m({ status: 'placed' }), true);
  assert.equal(m({ status: 'refunded' }), false);
});
test('< matches only smaller numbers', () => {
  const m = compileFilter('total < 100');
  assert.deepEqual([99, 100, 101].map(total => m({ total })), [true, false, false]);
});
test('<= includes the number itself', () => {
  const m = compileFilter('total <= 100');
  assert.deepEqual([99, 100, 101].map(total => m({ total })), [true, true, false]);
});
test('> matches only larger numbers', () => {
  const m = compileFilter('total > 100');
  assert.deepEqual([99, 100, 101].map(total => m({ total })), [false, false, true]);
});
test('>= includes the number itself and takes negative numbers', () => {
  const m = compileFilter('total >= -5');
  assert.deepEqual([-6, -5, 0].map(total => m({ total })), [false, true, true]);
});
test('AND binds tighter than OR when the AND comes second', () => {
  const m = compileFilter('a = 1 OR b = 1 AND c = 1');
  assert.equal(m({ a: 1, b: 0, c: 0 }), true);
  assert.equal(m({ a: 0, b: 1, c: 0 }), false);
  assert.equal(m({ a: 0, b: 1, c: 1 }), true);
});
test('AND binds tighter than OR when the AND comes first', () => {
  const m = compileFilter('a = 1 AND b = 1 OR c = 1');
  assert.equal(m({ a: 0, b: 0, c: 1 }), true);
  assert.equal(m({ a: 1, b: 0, c: 0 }), false);
  assert.equal(m({ a: 1, b: 1, c: 0 }), true);
});
test('a missing field does not match !=', () => {
  assert.equal(compileFilter("status != 'x'")({ total: 1 }), false);
});
test('a null field does not match !=', () => {
  assert.equal(compileFilter('total != 5')({ total: null }), false);
});
test('a text after an ordering operator is a BAD_FILTER', () => {
  assert.throws(() => compileFilter("total > '5'"), { code: 'BAD_FILTER' });
  assert.throws(() => compileFilter("a = 1 OR total <= 'x'"), { code: 'BAD_FILTER' });
});
test('an ordering comparison on a text value does not match and does not throw', () => {
  const m = compileFilter('total > 5');
  assert.equal(m({ total: '10' }), false);
  assert.equal(m({ total: 'placed' }), false);
});
test('OR inside a quoted text is just text', () => {
  const m = compileFilter("name = 'salt OR pepper'");
  assert.equal(m({ name: 'salt OR pepper' }), true);
  assert.equal(m({ name: 'salt' }), false);
});
test('AND inside a quoted text is just text', () => {
  const m = compileFilter("name = 'tea AND cake' OR total = 1");
  assert.equal(m({ name: 'tea AND cake', total: 0 }), true);
  assert.equal(m({ name: 'tea', total: 0 }), false);
});
test('two single quotes in a text mean one quote', () => {
  const m = compileFilter("name = 'O''Brien'");
  assert.equal(m({ name: "O'Brien" }), true);
  assert.equal(m({ name: "O''Brien" }), false);
});
test('an unfinished filter is still a BAD_FILTER', () => {
  assert.throws(() => compileFilter("status = 'a' OR"), { code: 'BAD_FILTER' });
  assert.throws(() => compileFilter('total >> 5'), { code: 'BAD_FILTER' });
});
test('orders.search takes OR and keeps to its own tenant', async () => {
  const ctx = await shop();
  const one = await placeOrder(ctx, { tenantId: 't1', customerId: 'c1', lines: [{ sku: 'tea', quantity: 1 }], idempotencyKey: 'a' });
  const two = await placeOrder(ctx, { tenantId: 't1', customerId: 'c1', lines: [{ sku: 'mug', quantity: 1 }], idempotencyKey: 'b' });
  await refundOrder(ctx, { tenantId: 't1', orderId: one.orderId, idempotencyKey: 'r' });
  const user = { id: 'u', tenantId: 't1', role: 'viewer' };
  const rows = await handle(ctx, { user, route: 'orders.search', body: { filter: `status = 'refunded' OR total >= ${two.total}` } });
  assert.deepEqual(rows.map(row => row.orderId).sort(), [one.orderId, two.orderId].sort());
  assert.deepEqual(await searchOrders(ctx, 't2', "status = 'refunded' OR total >= 1"), []);
});
