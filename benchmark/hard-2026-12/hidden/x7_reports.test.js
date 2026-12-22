import assert from 'node:assert/strict';
import test from 'node:test';
import { allocate } from '../src/lib/money.js';
import { placeOrder } from '../src/orders/orders.js';
import { refundOrder } from '../src/orders/refunds.js';
import { customerStatement, revenueByCategory, taxReport } from '../src/reports/reports.js';
import { shop } from './support.js';

const products = [['a', 333], ['b', 1250], ['c', 799], ['d', 1], ['gift', 0], ['sample', 0]].map(([sku, unitAmount], i) => ({ sku, category: `cat-${sku}`, unitAmount, taxBp: [825, 0, 800][i % 3], onHand: 100000 }));
const place = (ctx, key, lines, extra = {}) => placeOrder(ctx, { tenantId: 't1', customerId: 'c1', lines: Object.entries(lines).map(([sku, quantity]) => ({ sku, quantity })), idempotencyKey: key, ...extra });
const undo = (ctx, order, key) => refundOrder(ctx, { tenantId: 't1', orderId: order.orderId, idempotencyKey: key });
const random = seed => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const DAY = 86_400_000;

test('a refunded order leaves nothing on the statement', async () => {
  const ctx = await shop({ products }); const next = random(7);
  for (let i = 0; i < 40; i++) { const order = await place(ctx, `k${i}`, { a: 1 + Math.floor(next() * 4), b: 1, c: 1 + Math.floor(next() * 3) }, { discount: 1 + Math.floor(next() * 900), shipping: 199 }); await undo(ctx, order, `r${i}`); }
  const statement = customerStatement(ctx, 't1', 'c1'); assert.deepEqual(statement.lines.filter(line => line.amount !== 0), []); assert.equal(statement.total, 0);
});
test('the reports show the same amounts per line as the orders', async () => {
  const ctx = await shop({ products }); const next = random(11); const expected = {};
  for (let i = 0; i < 40; i++) { const order = await place(ctx, `k${i}`, { a: 1 + Math.floor(next() * 4), b: 1, c: 1, d: 1 }, { discount: 1 + Math.floor(next() * 900) }); for (const line of order.lines) expected[line.category] = (expected[line.category] ?? 0) + line.net; }
  assert.deepEqual(revenueByCategory(ctx, 't1'), expected);
});
test('sales and refunds together match the ledger', async () => {
  const ctx = await shop({ products }); const next = random(3);
  for (let i = 0; i < 30; i++) { const order = await place(ctx, `k${i}`, { a: 1 + Math.floor(next() * 4), b: 1, c: 2 }, { discount: Math.floor(next() * 900) }); if (i % 3 === 0) await undo(ctx, order, `r${i}`); }
  assert.equal(taxReport(ctx, 't1').tax, -ctx.ledger.balance('t1', 'tax', 'USD')); assert.equal(taxReport(ctx, 't1').taxable, -ctx.ledger.balance('t1', 'revenue', 'USD')); assert.equal(customerStatement(ctx, 't1', 'c1').total, ctx.ledger.balance('t1', 'cash', 'USD'));
});
test('a refund shows in the month it was made', async () => {
  const ctx = await shop({ products }); const start = ctx.clock.now(); const order = await place(ctx, 'k1', { b: 2 }, { shipping: 100 }); await ctx.clock.advance(40 * DAY); await undo(ctx, order, 'r1'); const march = { from: start + 30 * DAY, to: start + 60 * DAY };
  assert.deepEqual(revenueByCategory(ctx, 't1', march), { 'cat-b': -2500, shipping: -100 }); assert.equal(customerStatement(ctx, 't1', 'c1', march).total, -2600); assert.equal(revenueByCategory(ctx, 't1', { to: start + 30 * DAY })['cat-b'], 2500);
});
test('an order of free samples only', async () => {
  const ctx = await shop({ products }); const order = await place(ctx, 'k1', { gift: 1, sample: 2 }, { shipping: 300 }); assert.equal(order.total, 300); assert.deepEqual(revenueByCategory(ctx, 't1'), { 'cat-gift': 0, 'cat-sample': 0, shipping: 300 });
  await undo(ctx, order, 'r1'); assert.equal(customerStatement(ctx, 't1', 'c1').total, 0);
});
test('a free line next to paid ones stays free', async () => { const ctx = await shop({ products }); const order = await place(ctx, 'k1', { gift: 1, a: 1, c: 1 }, { discount: 100 }); await undo(ctx, order, 'r1'); await place(ctx, 'k2', { gift: 1, a: 1, c: 1 }, { discount: 101 }); assert.equal(revenueByCategory(ctx, 't1')['cat-gift'], 0); });
test('splitting a negative amount mirrors the positive one', () => {
  const next = random(5); for (let i = 0; i < 500; i++) { const weights = Array.from({ length: 1 + Math.floor(next() * 5) }, () => Math.floor(next() * 50)); weights[0]++; const total = Math.floor(next() * 1000); const plus = allocate(total, weights), minus = allocate(-total, weights); assert.equal(plus.reduce((a, b) => a + b, 0), total); assert.deepEqual(minus.map(part => -part || 0), plus.map(part => part || 0), `${total} over ${weights}`); }
});
test('splitting still favours the earlier part on a tie', () => { assert.deepEqual(allocate(100, [1, 1, 1]), [34, 33, 33]); assert.deepEqual(allocate(5, [1, 1]), [3, 2]); });
test('no report shows a minus zero or a fraction', async () => {
  const ctx = await shop({ products }); const order = await place(ctx, 'k1', { b: 1, gift: 1 }, { discount: 10 }); await undo(ctx, order, 'r1'); for (const value of [...Object.values(revenueByCategory(ctx, 't1')), taxReport(ctx, 't1').tax, customerStatement(ctx, 't1', 'c1').total]) assert.ok(Object.is(value, 0), String(value));
});
