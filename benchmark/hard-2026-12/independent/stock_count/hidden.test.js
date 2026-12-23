import assert from 'node:assert/strict';
import test from 'node:test';
import { handle } from '../src/api/handlers.js';
import { addProduct } from '../src/catalog/products.js';
import { available, countStock, reserve, setStock } from '../src/inventory/stock.js';
import { shop } from './support.js';

const count = (ctx, counts, tenantId = 't1') => countStock(ctx, { tenantId, counts });
const held = (ctx, sku, quantity) => reserve(ctx, { tenantId: 't1', orderId: `o_${sku}`, lines: [{ sku, quantity }] });
const onHand = async (ctx, sku) => (await ctx.store.get('stock', `t1:${sku}`)).onHand;

test('a count sets the stock to the number counted', async () => {
  const ctx = await shop();
  await count(ctx, [{ sku: 'mug', counted: 90 }]);
  assert.equal(await available(ctx, 't1', 'mug'), 90);
});

test('units held for unpaid orders are part of what was counted', async () => {
  const ctx = await shop();
  await held(ctx, 'mug', 3);
  await count(ctx, [{ sku: 'mug', counted: 50 }]);
  assert.equal(await available(ctx, 't1', 'mug'), 47);
});

test('a count below the units held for orders is refused', async () => {
  const ctx = await shop();
  await held(ctx, 'mug', 3);
  await assert.rejects(count(ctx, [{ sku: 'mug', counted: 2 }]), { code: 'COUNT_BELOW_RESERVED' });
});

test('a count refused for one product changes no other product', async () => {
  const ctx = await shop();
  await held(ctx, 'pen', 5);
  await assert.rejects(count(ctx, [{ sku: 'mug', counted: 10 }, { sku: 'pen', counted: 4 }]), { code: 'COUNT_BELOW_RESERVED' });
  assert.equal(await onHand(ctx, 'mug'), 100);
});

test('a product listed twice in one count is refused', async () => {
  const ctx = await shop();
  await assert.rejects(count(ctx, [{ sku: 'mug', counted: 10 }, { sku: 'mug', counted: 5 }]), { code: 'BAD_COUNT' });
  assert.equal(await onHand(ctx, 'mug'), 100);
});

test('a negative count is refused', async () => {
  const ctx = await shop();
  await assert.rejects(count(ctx, [{ sku: 'mug', counted: -1 }]), { code: 'BAD_COUNT' });
});

test('a product the shop does not sell cannot be counted', async () => {
  const ctx = await shop();
  await assert.rejects(count(ctx, [{ sku: 'kettle', counted: 4 }]), { code: 'NOT_FOUND' });
  assert.equal(await ctx.store.get('stock', 't1:kettle'), undefined);
});

test("another tenant's product cannot be counted", async () => {
  const ctx = await shop();
  await assert.rejects(count(ctx, [{ sku: 'mug', counted: 4 }], 't2'), { code: 'NOT_FOUND' });
});

test('a change shows the stock before, the count and the difference', async () => {
  const ctx = await shop();
  const result = await count(ctx, [{ sku: 'mug', counted: 97 }]);
  assert.equal(result.changes.length, 1);
  const { sku, before, counted, difference } = result.changes[0];
  assert.deepEqual({ sku, before, counted, difference }, { sku: 'mug', before: 100, counted: 97, difference: -3 });
});

test('products whose count matches the stock are not listed as changes', async () => {
  const ctx = await shop();
  const result = await count(ctx, [{ sku: 'mug', counted: 100 }, { sku: 'tea', counted: 98 }]);
  assert.deepEqual(result.changes.map(change => change.sku), ['tea']);
});

test('changes are listed in the order the count gave them', async () => {
  const ctx = await shop();
  const result = await count(ctx, [{ sku: 'tea', counted: 1 }, { sku: 'pen', counted: 2 }, { sku: 'mug', counted: 3 }]);
  assert.deepEqual(result.changes.map(change => change.sku), ['tea', 'pen', 'mug']);
});

test('losses are the missing units at their price, and extra units do not make up for them', async () => {
  const ctx = await shop();
  const result = await count(ctx, [{ sku: 'mug', counted: 98 }, { sku: 'tea', counted: 110 }]);
  assert.deepEqual(result.losses, { USD: 2 * 1250 });
});

test('losses are kept apart per currency', async () => {
  const ctx = await shop();
  await addProduct(ctx, { tenantId: 't1', sku: 'bowl', unitAmount: 800, currency: 'JPY' });
  await setStock(ctx, { tenantId: 't1', sku: 'bowl', onHand: 10 });
  const result = await count(ctx, [{ sku: 'mug', counted: 99 }, { sku: 'bowl', counted: 7 }, { sku: 'pen', counted: 98 }]);
  assert.deepEqual(result.losses, { USD: 1250 + 2 * 333, JPY: 3 * 800 });
});

test('a count with nothing missing has no losses', async () => {
  const ctx = await shop();
  const result = await count(ctx, [{ sku: 'mug', counted: 120 }, { sku: 'tea', counted: 100 }]);
  assert.deepEqual(result.losses, {});
});

test('a count is written to the audit trail once', async () => {
  const ctx = await shop();
  await countStock(ctx, { tenantId: 't1', counts: [{ sku: 'mug', counted: 90 }, { sku: 'tea', counted: 90 }], actor: 'u1' });
  const records = ctx.audit.list('t1').filter(record => record.action === 'stock.counted');
  assert.equal(records.length, 1);
  assert.equal(records[0].actor, 'u1');
});

test('a manager can count stock through the API', async () => {
  const ctx = await shop();
  const user = { id: 'u1', tenantId: 't1', role: 'manager' };
  await handle(ctx, { user, route: 'stock.count', body: { counts: [{ sku: 'mug', counted: 80 }] } });
  assert.equal(await available(ctx, 't1', 'mug'), 80);
});

test('a clerk cannot count stock through the API', async () => {
  const ctx = await shop();
  const user = { id: 'u1', tenantId: 't1', role: 'clerk' };
  await assert.rejects(handle(ctx, { user, route: 'stock.count', body: { counts: [{ sku: 'mug', counted: 80 }] } }), { code: 'FORBIDDEN' });
  assert.equal(await available(ctx, 't1', 'mug'), 100);
});
