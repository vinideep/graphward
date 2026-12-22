import assert from 'node:assert/strict';
import test from 'node:test';
import { handle } from '../src/api/handlers.js';
import { available } from '../src/inventory/stock.js';
import { getOrder, placeOrder } from '../src/orders/orders.js';
import { refundOrder } from '../src/orders/refunds.js';
import { customerTotals } from '../src/projections/customers.js';
import { customerStatement, revenueByCategory, taxReport } from '../src/reports/reports.js';
import { fakeGateway, shop } from './support.js';

const place = (ctx, extra = {}) => placeOrder(ctx, { tenantId: 't1', customerId: 'c1', lines: [{ sku: 'mug', quantity: 3 }, { sku: 'pen', quantity: 7 }], discount: 1000, shipping: 599, idempotencyKey: 'k1', ...extra });
const refund = (ctx, orderId, key, extra = {}) => refundOrder(ctx, { tenantId: 't1', orderId, idempotencyKey: key, ...extra });
const books = ctx => Object.fromEntries(['cash', 'revenue', 'tax', 'shipping'].map(account => [account, ctx.ledger.balance('t1', account, 'USD')]));
const state = async (ctx, orderId) => ({ books: books(ctx), audit: ctx.audit.list('t1').length, events: ctx.log.raw().length, mug: await available(ctx, 't1', 'mug'), pen: await available(ctx, 't1', 'pen'), order: await getOrder(ctx, 't1', orderId), paidBack: ctx.gateway.refunds.length });
const agrees = ctx => {
  const { cash, revenue, tax, shipping } = books(ctx); const { shipping: shippingIncome = 0, ...goods } = revenueByCategory(ctx, 't1');
  assert.equal(Object.values(goods).reduce((a, b) => a + b, 0), -revenue || 0, 'revenue report'); assert.equal(shippingIncome, -shipping || 0, 'shipping'); assert.equal(taxReport(ctx, 't1').tax, -tax || 0, 'tax report');
  assert.equal(customerStatement(ctx, 't1', 'c1').total, cash, 'statement');
};

test('one unit at a time adds up to exactly what was paid', async () => {
  const ctx = await shop(); const order = await place(ctx); let total = 0, n = 0;
  for (const [sku, quantity] of [['pen', 7], ['mug', 3]]) for (let i = 0; i < quantity; i++) total += (await refund(ctx, order.orderId, `r${n++}`, { lines: [{ sku, quantity: 1 }] })).total;
  assert.equal(total, order.total); assert.deepEqual(books(ctx), { cash: 0, revenue: 0, tax: 0, shipping: 0 });
});
test('a unit is worth its share of price, discount and tax', async () => {
  const ctx = await shop(); const order = await place(ctx); const line = order.lines.find(item => item.sku === 'mug');
  const part = await refund(ctx, order.orderId, 'r1', { lines: [{ sku: 'mug', quantity: 2 }] });
  assert.ok(Math.abs(part.total - ((line.net + line.tax) * 2) / 3) <= 2, `${part.total}`);
});
test('the reports agree with the ledger after every partial refund', async () => {
  const ctx = await shop(); const order = await place(ctx); agrees(ctx);
  for (const [i, lines] of [[{ sku: 'pen', quantity: 2 }], [{ sku: 'mug', quantity: 1 }, { sku: 'pen', quantity: 3 }], undefined].entries()) { await refund(ctx, order.orderId, `r${i}`, { lines }); agrees(ctx); }
  assert.equal(books(ctx).cash, 0);
});
test('a report by category shows the goods that came back', async () => {
  const ctx = await shop(); const order = await place(ctx, { discount: 0 }); await refund(ctx, order.orderId, 'r1', { lines: [{ sku: 'pen', quantity: 7 }] });
  const report = revenueByCategory(ctx, 't1'); assert.equal(report.kitchen, 3750); assert.equal(report.office, 0); assert.equal(report.shipping, 599);
});
test('shipping is refunded with the last unit only', async () => {
  const ctx = await shop(); const order = await place(ctx); await refund(ctx, order.orderId, 'r1', { lines: [{ sku: 'pen', quantity: 7 }, { sku: 'mug', quantity: 2 }] });
  assert.equal(books(ctx).shipping, -599); await refund(ctx, order.orderId, 'r2', { lines: [{ sku: 'mug', quantity: 1 }] }); assert.equal(books(ctx).shipping, 0);
});
test('the status follows, and without lines the rest is refunded', async () => {
  const ctx = await shop(); const order = await place(ctx); const first = await refund(ctx, order.orderId, 'r1', { lines: [{ sku: 'mug', quantity: 1 }] });
  assert.equal((await getOrder(ctx, 't1', order.orderId)).status, 'partially_refunded'); const rest = await refund(ctx, order.orderId, 'r2');
  assert.equal(first.total + rest.total, order.total); assert.equal((await getOrder(ctx, 't1', order.orderId)).status, 'refunded'); assert.equal(await available(ctx, 't1', 'mug'), 100);
  await assert.rejects(refund(ctx, order.orderId, 'r3'), { code: 'ALREADY_REFUNDED' });
});
test('only the returned units go back on the shelf, or none', async () => {
  const ctx = await shop(); const order = await place(ctx); await refund(ctx, order.orderId, 'r1', { lines: [{ sku: 'mug', quantity: 2 }] });
  assert.equal(await available(ctx, 't1', 'mug'), 99); assert.equal(await available(ctx, 't1', 'pen'), 93);
  await refund(ctx, order.orderId, 'r2', { lines: [{ sku: 'pen', quantity: 5 }], restock: false }); assert.equal(await available(ctx, 't1', 'pen'), 93);
});
test('too many units is refused and changes nothing', async () => {
  const ctx = await shop(); const order = await place(ctx); await refund(ctx, order.orderId, 'r1', { lines: [{ sku: 'mug', quantity: 2 }] }); const before = await state(ctx, order.orderId);
  await assert.rejects(refund(ctx, order.orderId, 'r2', { lines: [{ sku: 'pen', quantity: 1 }, { sku: 'mug', quantity: 2 }] }), { code: 'REFUND_EXCEEDS_ORDER' }); assert.deepEqual(await state(ctx, order.orderId), before);
});
test('a product listed twice counts with its total', async () => {
  const ctx = await shop(); const order = await place(ctx); await assert.rejects(refund(ctx, order.orderId, 'r1', { lines: [{ sku: 'mug', quantity: 2 }, { sku: 'mug', quantity: 2 }] }), { code: 'REFUND_EXCEEDS_ORDER' });
  await refund(ctx, order.orderId, 'r2', { lines: [{ sku: 'mug', quantity: 1 }, { sku: 'mug', quantity: 1 }] }); assert.equal(await available(ctx, 't1', 'mug'), 99);
});
test('a line that makes no sense is refused', async () => {
  const ctx = await shop(); const order = await place(ctx); const before = await state(ctx, order.orderId);
  for (const [i, lines] of [[{ sku: 'tea', quantity: 1 }], [{ sku: 'mug', quantity: 0 }], [{ sku: 'mug', quantity: -1 }], [{ sku: 'mug', quantity: 1.5 }], []].entries()) await assert.rejects(refund(ctx, order.orderId, `r${i}`, { lines }), { code: 'BAD_REFUND' }, JSON.stringify(lines));
  assert.deepEqual(await state(ctx, order.orderId), before);
});
test('the same key repeats the result, also once everything is refunded', async () => {
  const ctx = await shop(); const order = await place(ctx); const lines = [{ sku: 'mug', quantity: 1 }]; const first = await refund(ctx, order.orderId, 'r1', { lines }); await refund(ctx, order.orderId, 'r2');
  assert.deepEqual(await refund(ctx, order.orderId, 'r1', { lines }), first); assert.equal(ctx.gateway.refunds.length, 2);
  await assert.rejects(refund(ctx, order.orderId, 'r1', { lines: [{ sku: 'mug', quantity: 2 }] }), { code: 'IDEMPOTENCY_CONFLICT' }); await assert.rejects(refund(ctx, order.orderId, 'r1', { lines, restock: false }), { code: 'IDEMPOTENCY_CONFLICT' });
});
test('two refunds at the same time cannot return more than was bought', async () => {
  const ctx = await shop(); const order = await place(ctx); const lines = [{ sku: 'mug', quantity: 2 }];
  const results = await Promise.allSettled([refund(ctx, order.orderId, 'r1', { lines }), refund(ctx, order.orderId, 'r2', { lines })]);
  assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected']); assert.equal(await available(ctx, 't1', 'mug'), 99); agrees(ctx);
});
test('when the payment provider fails nothing changes and the key can be used again', async () => {
  const gateway = fakeGateway(); const ctx = await shop({ gateway }); const order = await place(ctx); const before = await state(ctx, order.orderId); const works = gateway.refund; const lines = [{ sku: 'mug', quantity: 1 }];
  gateway.refund = async () => { throw new Error('offline'); }; await assert.rejects(refund(ctx, order.orderId, 'r1', { lines }), /offline/); assert.deepEqual(await state(ctx, order.orderId), before);
  gateway.refund = works; await refund(ctx, order.orderId, 'r1', { lines }); assert.equal(await available(ctx, 't1', 'mug'), 98);
});
test('each refund is audited once with its actor', async () => {
  const ctx = await shop(); const order = await place(ctx); await refund(ctx, order.orderId, 'r1', { lines: [{ sku: 'mug', quantity: 1 }], actor: 'u7' });
  const records = ctx.audit.list('t1').filter(record => record.action.includes('refund')); assert.equal(records.length, 1); assert.equal(records[0].actor, 'u7'); assert.equal(records[0].subject, order.orderId);
});
test('the API passes lines and restock on', async () => {
  const ctx = await shop(); const order = await place(ctx);
  await handle(ctx, { user: { id: 'm', tenantId: 't1', role: 'manager' }, route: 'orders.refund', body: { orderId: order.orderId, lines: [{ sku: 'mug', quantity: 1 }], restock: false, idempotencyKey: 'r1' } });
  assert.equal(await available(ctx, 't1', 'mug'), 97); assert.equal((await getOrder(ctx, 't1', order.orderId)).status, 'partially_refunded');
});
test('refunds in the log from before the change are still whole-order refunds', async () => {
  const ctx = await shop();
  ctx.log.restore({ tenantId: 't1', type: 'order.placed', version: 2, data: { orderId: 'old', customerId: 'c1', currency: 'USD', lines: [{ sku: 'mug', category: 'kitchen', quantity: 3, gross: 3750, tax: 200 }, { sku: 'pen', category: 'office', quantity: 1, gross: 333, tax: 27 }], discount: 100, shipping: 500, total: 4710 } });
  ctx.log.restore({ tenantId: 't1', type: 'order.refunded', version: 1, data: { refundId: 'ref_old', orderId: 'old', total: 4710 } });
  assert.deepEqual(revenueByCategory(ctx, 't1'), { kitchen: 0, office: 0, shipping: 0 }); assert.equal(customerStatement(ctx, 't1', 'c1').total, 0); assert.equal(taxReport(ctx, 't1').tax, 0);
});
test('customer totals count what was paid back', async () => {
  const ctx = await shop(); const order = await place(ctx); const part = await refund(ctx, order.orderId, 'r1', { lines: [{ sku: 'mug', quantity: 1 }] }); assert.equal((await customerTotals(ctx, 't1')).c1.refunded, part.total);
});
test("another tenant's order is not found", async () => {
  const ctx = await shop(); const order = await place(ctx); await assert.rejects(refundOrder(ctx, { tenantId: 't2', orderId: order.orderId, lines: [{ sku: 'mug', quantity: 1 }], idempotencyKey: 'r1' }), { code: 'NOT_FOUND' });
});
