import assert from 'node:assert/strict';
import test from 'node:test';
import { available, confirm, release, reserve, sweepExpired } from '../src/inventory/stock.js';
import { shop } from './support.js';

test('a reservation holds units until it is released', async () => {
  const ctx = await shop();
  await reserve(ctx, { tenantId: 't1', orderId: 'o1', lines: [{ sku: 'mug', quantity: 3 }] });
  assert.equal(await available(ctx, 't1', 'mug'), 97);
  await release(ctx, 't1', 'o1');
  assert.equal(await available(ctx, 't1', 'mug'), 100);
});
test('more than there is cannot be reserved', async () => {
  const ctx = await shop();
  await assert.rejects(reserve(ctx, { tenantId: 't1', orderId: 'o1', lines: [{ sku: 'mug', quantity: 101 }] }), { code: 'OUT_OF_STOCK' });
});
test('a confirmed reservation leaves the shelf', async () => {
  const ctx = await shop();
  await reserve(ctx, { tenantId: 't1', orderId: 'o1', lines: [{ sku: 'mug', quantity: 3 }] });
  await confirm(ctx, 't1', 'o1');
  assert.equal(await available(ctx, 't1', 'mug'), 97);
});
test('unpaid reservations expire', async () => {
  const ctx = await shop();
  await reserve(ctx, { tenantId: 't1', orderId: 'o1', lines: [{ sku: 'mug', quantity: 3 }], ttlMs: 1000 });
  await ctx.clock.advance(1000);
  assert.equal(await sweepExpired(ctx), 1);
  assert.equal(await available(ctx, 't1', 'mug'), 100);
});
