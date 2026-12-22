import assert from 'node:assert/strict';
import test from 'node:test';
import { placeOrder } from '../src/orders/orders.js';
import { refundOrder } from '../src/orders/refunds.js';
import { customerTotals, saveSnapshot } from '../src/projections/customers.js';
import { customerStatement, revenueByCategory, taxReport } from '../src/reports/reports.js';
import { shop } from './support.js';

const place = (ctx, key, extra = {}) => placeOrder(ctx, { tenantId: 't1', customerId: 'c1', lines: [{ sku: 'mug', quantity: 2 }, { sku: 'tea', quantity: 2 }], idempotencyKey: key, ...extra });

test('revenue and tax follow the orders', async () => {
  const ctx = await shop();
  await place(ctx, 'k1', { shipping: 500 });
  assert.deepEqual(revenueByCategory(ctx, 't1'), { kitchen: 2500, food: 998, shipping: 500 });
  assert.deepEqual(taxReport(ctx, 't1'), { currency: 'USD', taxable: 3498, tax: 200 });
});
test('a statement shows what the customer paid', async () => {
  const ctx = await shop();
  const kept = await place(ctx, 'k1');
  const returned = await place(ctx, 'k2');
  await refundOrder(ctx, { tenantId: 't1', orderId: returned.orderId, idempotencyKey: 'r1' });
  assert.equal(customerStatement(ctx, 't1', 'c1').total, kept.total);
});
test('customer totals are the same with a snapshot', async () => {
  const ctx = await shop();
  await place(ctx, 'k1');
  await saveSnapshot(ctx, 't1');
  await place(ctx, 'k2');
  assert.equal((await customerTotals(ctx, 't1')).c1.orders, 2);
});
test('orders from version 1 are still read', async () => {
  const ctx = await shop();
  ctx.log.restore({ tenantId: 't1', type: 'order.placed', version: 1, data: { orderId: 'old', customerId: 'c9', total: 19.99, lines: [{ sku: 'x', quantity: 1, price: 19.99 }] } });
  assert.equal(customerStatement(ctx, 't1', 'c9').total, 1999);
});
