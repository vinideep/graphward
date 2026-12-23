import assert from 'node:assert/strict';
import test from 'node:test';
import { handle } from '../src/api/handlers.js';
import { placeOrder } from '../src/orders/orders.js';
import { refundOrder } from '../src/orders/refunds.js';
import { customerTotals, saveSnapshot } from '../src/projections/customers.js';
import * as reports from '../src/reports/reports.js';
import { shop } from './support.js';

const products = [{ sku: 'mug', category: 'kitchen', unitAmount: 1250, taxBp: 800 }, { sku: 'pen', category: 'office', unitAmount: 333, taxBp: 825 }, { sku: 'fan', category: 'home', unitAmount: 500, currency: 'JPY' }];
const place = (ctx, key, extra = {}) => placeOrder(ctx, { tenantId: 't1', customerId: 'c1', lines: [{ sku: 'mug', quantity: 2 }, { sku: 'pen', quantity: 2 }], idempotencyKey: key, ...extra });
const V1 = { orderId: 'v1', customerId: 'c1', total: 21.09, discount: 1.1, lines: [{ sku: 'x', quantity: 2, price: 10.55, tax: 1.09 }] };
const v2 = (orderId, currency, total, extra = {}) => ({ orderId, customerId: 'c1', currency, lines: [{ sku: 'y', category: 'home', quantity: 1, gross: total, tax: 0 }], discount: 0, shipping: 0, total, ...extra });
const restore = (ctx, version, data, type = 'order.placed') => ctx.log.restore({ tenantId: 't1', type, version, data });
const last = ctx => ctx.log.raw().at(-1);

test('new orders are written as version 3', async () => {
  const ctx = await shop({ products }); const discounts = [{ code: 'SPRING', amount: 300 }, { code: 'VIP', amount: 100 }]; await place(ctx, 'k1', { discounts, channel: 'phone' }); const event = last(ctx);
  assert.equal(event.version, 3); assert.deepEqual(event.data.discounts, discounts); assert.equal(event.data.channel, 'phone'); assert.equal('discount' in event.data, false);
});
test('several discounts are all taken off', async () => {
  const ctx = await shop({ products }); const order = await place(ctx, 'k1', { discounts: [{ code: 'SPRING', amount: 300 }, { code: 'VIP', amount: 100 }] }); const same = await place(ctx, 'k2', { discount: 400 }); assert.equal(order.total, same.total); assert.ok(order.total < 3500);
});
test('the old discount number still works, as code manual', async () => {
  const ctx = await shop({ products }); await place(ctx, 'k1', { discount: 400 }); assert.deepEqual(last(ctx).data.discounts, [{ code: 'manual', amount: 400 }]); assert.equal(last(ctx).data.channel, 'web'); await place(ctx, 'k2'); assert.deepEqual(last(ctx).data.discounts, []);
});
test('discounts that make no sense are refused', async () => {
  const ctx = await shop({ products }); const before = ctx.log.raw().length;
  for (const [i, extra] of [{ discount: 1, discounts: [{ code: 'A', amount: 1 }] }, { discounts: [{ code: 'A', amount: 3000 }, { code: 'B', amount: 3000 }] }, { discounts: [{ code: 'A', amount: -5 }] }, { discounts: [{ code: 'A', amount: 500 }, { code: 'B', amount: -100 }] }, { discounts: [{ code: 'A', amount: 1.5 }] }].entries()) await assert.rejects(place(ctx, `k${i}`, extra), { code: 'BAD_DISCOUNT' }, JSON.stringify(extra));
  assert.equal(ctx.log.raw().length, before); assert.equal(ctx.gateway.charges.length, 0);
});
test('events of versions 1 and 2 are read as version 3', async () => {
  const ctx = await shop({ products }); restore(ctx, 1, V1); restore(ctx, 2, v2('v2', 'USD', 900, { discount: 100 })); restore(ctx, 2, v2('v2b', 'USD', 900));
  assert.deepEqual(ctx.log.read('t1').map(event => [event.version, event.data.channel, event.data.discounts, 'discount' in event.data]), [[3, 'unknown', [{ code: 'manual', amount: 110 }], false], [3, 'unknown', [{ code: 'manual', amount: 100 }], false], [3, 'unknown', [], false]]);
});
test('the stored events stay as they were', async () => { const ctx = await shop({ products }); restore(ctx, 1, V1); restore(ctx, 2, v2('v2', 'USD', 900, { discount: 100 })); const before = ctx.log.raw(); ctx.log.read('t1'); await customerTotals(ctx, 't1'); await saveSnapshot(ctx, 't1'); assert.deepEqual(ctx.log.raw(), before); });
test('a version from the future is refused', async () => { const ctx = await shop({ products }); restore(ctx, 4, { orderId: 'x' }); assert.throws(() => ctx.log.read('t1'), { code: 'UNKNOWN_EVENT_VERSION' }); });
test('the reports are right for all versions together', async () => {
  const ctx = await shop({ products }); restore(ctx, 1, V1); restore(ctx, 2, v2('v2', 'USD', 900, { lines: [{ sku: 'y', category: 'home', quantity: 1, gross: 1000, tax: 0 }], discount: 100 })); const order = await place(ctx, 'k1', { discounts: [{ code: 'A', amount: 200 }, { code: 'B', amount: 133 }] });
  assert.equal(reports.customerStatement(ctx, 't1', 'c1').total, 2109 + 900 + order.total); const revenue = reports.revenueByCategory(ctx, 't1'); assert.equal(revenue.other, 2000); assert.equal(revenue.home, 900); assert.equal(revenue.kitchen + revenue.office, 3166 - 333);
});
test('customer totals are kept per currency', async () => {
  const ctx = await shop({ products }); const usd = await place(ctx, 'k1'); await place(ctx, 'k2', { currency: 'JPY', lines: [{ sku: 'fan', quantity: 3 }] }); await refundOrder(ctx, { tenantId: 't1', orderId: usd.orderId, idempotencyKey: 'r1' });
  const { c1 } = await customerTotals(ctx, 't1'); assert.deepEqual(c1.spent, { USD: usd.total, JPY: 1500 }); assert.deepEqual(c1.refunded, { USD: usd.total }); assert.equal(c1.orders, 2);
});
test('a snapshot from before the change does not spoil the totals', async () => {
  const ctx = await shop({ products }); restore(ctx, 1, V1); restore(ctx, 2, v2('a', 'USD', 900)); restore(ctx, 2, v2('b', 'JPY', 700)); restore(ctx, 1, { refundId: 'r', orderId: 'b', total: 700 }, 'order.refunded');
  const expected = (await customerTotals(ctx, 't1')).c1; assert.deepEqual(expected.spent, { USD: 3009, JPY: 700 });
  await ctx.store.put('snapshots', 'customers:t1', { upTo: 3, state: { customers: { c1: { orders: 3, spent: 3709, refunded: 0, lastOrderAt: ctx.clock.now() } }, orderCustomer: { v1: 'c1', a: 'c1', b: 'c1' } } });
  assert.deepEqual((await customerTotals(ctx, 't1')).c1, expected); await place(ctx, 'k1'); await saveSnapshot(ctx, 't1'); assert.equal((await customerTotals(ctx, 't1')).c1.orders, 4); assert.equal((await customerTotals(ctx, 't1')).c1.spent.JPY, 700);
});
test('new snapshots are used, and events after them are added once', async () => {
  const ctx = await shop({ products }); const a = await place(ctx, 'k1'); await saveSnapshot(ctx, 't1'); await saveSnapshot(ctx, 't1'); await place(ctx, 'k2', { currency: 'JPY', lines: [{ sku: 'fan', quantity: 1 }] }); await refundOrder(ctx, { tenantId: 't1', orderId: a.orderId, idempotencyKey: 'r1' });
  const starts = []; const read = ctx.log.read; ctx.log.read = (tenantId, after = 0) => { starts.push(after); return read(tenantId, after); };
  const { c1 } = await customerTotals(ctx, 't1'); assert.deepEqual([c1.orders, c1.spent, c1.refunded], [2, { USD: a.total, JPY: 500 }, { USD: a.total }]); assert.ok(starts.every(after => after > 0), 'the log is not replayed from the start');
});
test('the discount report adds up per code, currency and time', async () => {
  const ctx = await shop({ products }); restore(ctx, 2, v2('v2', 'USD', 900, { discount: 100 })); const a = await place(ctx, 'k1', { discounts: [{ code: 'A', amount: 200 }, { code: 'B', amount: 50 }] }); await place(ctx, 'k2', { currency: 'JPY', lines: [{ sku: 'fan', quantity: 1 }], discounts: [{ code: 'A', amount: 7 }] });
  await refundOrder(ctx, { tenantId: 't1', orderId: a.orderId, idempotencyKey: 'r1' }); const noon = ctx.clock.now() + 1000; await ctx.clock.advance(2000); await place(ctx, 'k3', { discounts: [{ code: 'A', amount: 1 }] });
  assert.deepEqual(reports.discountReport(ctx, 't1'), { manual: 100, A: 201, B: 50 }); assert.deepEqual(reports.discountReport(ctx, 't1', { currency: 'JPY' }), { A: 7 }); assert.deepEqual(reports.discountReport(ctx, 't1', { from: noon }), { A: 1 });
});
test('the API takes the new fields and serves the new report', async () => {
  const ctx = await shop({ products }); const user = { id: 'm', tenantId: 't1', role: 'manager' };
  await handle(ctx, { user, route: 'orders.place', body: { customerId: 'c1', lines: [{ sku: 'mug', quantity: 1 }], discounts: [{ code: 'A', amount: 10 }], channel: 'shop', idempotencyKey: 'k1' } });
  assert.equal(last(ctx).data.channel, 'shop'); assert.deepEqual(await handle(ctx, { user, route: 'reports.discounts' }), { A: 10 }); await assert.rejects(handle(ctx, { user: { ...user, role: 'clerk' }, route: 'reports.discounts' }), { code: 'FORBIDDEN' });
});
