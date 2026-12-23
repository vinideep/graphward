import assert from 'node:assert/strict';
import test from 'node:test';
import { available, confirm, release, reserve, sweepExpired } from '../src/inventory/stock.js';
import { createLocks } from '../src/lib/locks.js';
import { placeOrder } from '../src/orders/orders.js';
import { fakeGateway, shop } from './support.js';

const products = [{ sku: 'a', unitAmount: 100, onHand: 5 }, { sku: 'b', unitAmount: 100, onHand: 5 }, { sku: 'c', unitAmount: 100, onHand: 5 }];
const buy = (ctx, key, lines, customerId = key) => placeOrder(ctx, { tenantId: 't1', customerId, lines: Object.entries(lines).map(([sku, quantity]) => ({ sku, quantity })), idempotencyKey: key });
const within = (promise, what) => { let timer; return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`hangs: ${what}`)), 3000); })]).finally(() => clearTimeout(timer)); };
const kept = gateway => gateway.charges.length - gateway.refunds.length;

test('the last units are sold once', async () => {
  const ctx = await shop({ products }); const results = await within(Promise.allSettled(Array.from({ length: 12 }, (_, i) => buy(ctx, `k${i}`, { a: 1 }))), 'orders');
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 5); assert.equal(await available(ctx, 't1', 'a'), 0);
  assert.ok(results.filter(result => result.status === 'rejected').every(result => result.reason.code === 'OUT_OF_STOCK')); assert.equal(kept(ctx.gateway), 5);
});
test('orders that list the same products in another order do not hang', async () => {
  const ctx = await shop({ products: products.map(product => ({ ...product, onHand: 50 })) });
  const orders = [{ a: 1, b: 1, c: 1 }, { c: 1, b: 1, a: 1 }, { b: 1, a: 1 }, { a: 1, c: 1 }, { c: 1, a: 1, b: 1 }];
  await within(Promise.all(Array.from({ length: 20 }, (_, i) => buy(ctx, `k${i}`, orders[i % orders.length]))), 'orders'); assert.equal(await available(ctx, 't1', 'a'), 30);
});
test('a failed checkout leaves no product held', async () => {
  const ctx = await shop({ products }); await assert.rejects(buy(ctx, 'k1', { a: 3, b: 9 }), { code: 'OUT_OF_STOCK' });
  assert.equal(await available(ctx, 't1', 'a'), 5); assert.equal(await available(ctx, 't1', 'b'), 5);
});
test('after an error the same customer can try again', async () => {
  const gateway = fakeGateway(); const ctx = await shop({ products, gateway }); const works = gateway.charge; gateway.charge = async () => { throw new Error('declined'); };
  await assert.rejects(buy(ctx, 'k1', { a: 5 }), /declined/); assert.equal(await available(ctx, 't1', 'a'), 5);
  gateway.charge = works; await within(buy(ctx, 'k1', { a: 5 }), 'the second try'); assert.equal(await available(ctx, 't1', 'a'), 0);
});
test('a lock is free again after its work failed', async () => {
  const { withLocks } = createLocks(); await assert.rejects(withLocks(['x', 'y'], async () => { throw new Error('no'); }), /no/); assert.equal(await within(withLocks(['y', 'x'], async () => 'ok'), 'the lock'), 'ok');
});
test('naming a lock twice does not hang', async () => { const { withLocks } = createLocks(); assert.equal(await within(withLocks(['x', 'x'], async () => 'ok'), 'the lock'), 'ok'); });
test('a payment that outlasts the reservation ends with goods or without a charge', async () => {
  const gateway = fakeGateway(); const ctx = await shop({ products, gateway }); const charge = gateway.charge; let pay; const asked = new Promise(resolve => { gateway.charge = async request => { resolve(); await new Promise(done => { pay = done; }); return charge(request); }; });
  const slow = buy(ctx, 'slow', { a: 5 }).then(() => 'placed', () => 'failed'); await within(asked, 'payment'); gateway.charge = charge;
  await ctx.clock.advance(60 * 60_000); await sweepExpired(ctx); const second = await within(buy(ctx, 'fast', { a: 5 }).then(() => 'placed', () => 'failed'), 'the second order'); pay();
  const first = await within(slow, 'the slow order'); const placed = [first, second].filter(result => result === 'placed').length;
  assert.equal(placed, 1); assert.equal(kept(gateway), placed, 'charges kept = orders placed'); assert.equal(await available(ctx, 't1', 'a'), 0);
});
test('nobody waits for the payment of somebody else', async () => {
  const gateway = fakeGateway(); const ctx = await shop({ products, gateway }); const charge = gateway.charge; let pay; const asked = new Promise(resolve => { gateway.charge = async request => { resolve(); await new Promise(done => { pay = done; }); return charge(request); }; });
  const slow = buy(ctx, 'slow', { a: 1 }); await within(asked, 'payment'); gateway.charge = charge;
  await within(buy(ctx, 'k1', { b: 1 }), 'another product'); await within(buy(ctx, 'k2', { a: 1 }), 'the same product'); pay(); await within(slow, 'the slow order');
});
test('work on different keys runs side by side', async () => {
  const { withLocks } = createLocks(); let open; const gate = new Promise(resolve => { open = resolve; }); const first = withLocks(['x'], () => gate); await within(withLocks(['y'], async () => open()), 'another key'); await within(first, 'the first');
});
test('releasing, expiring and confirming at once counts the units once', async () => {
  const ctx = await shop({ products }); await reserve(ctx, { tenantId: 't1', orderId: 'o1', lines: [{ sku: 'a', quantity: 2 }], ttlMs: 10 }); await ctx.clock.advance(20);
  await within(Promise.all([release(ctx, 't1', 'o1'), sweepExpired(ctx), release(ctx, 't1', 'o1'), sweepExpired(ctx)]), 'release'); assert.equal(await available(ctx, 't1', 'a'), 5);
  await reserve(ctx, { tenantId: 't1', orderId: 'o2', lines: [{ sku: 'a', quantity: 2 }] }); const both = await within(Promise.allSettled([confirm(ctx, 't1', 'o2'), confirm(ctx, 't1', 'o2')]), 'confirm');
  assert.ok(both.some(result => result.status === 'fulfilled')); assert.equal(await available(ctx, 't1', 'a'), 3);
});
test('one release at a time also when it meets a confirmation', async () => {
  const ctx = await shop({ products }); await reserve(ctx, { tenantId: 't1', orderId: 'o1', lines: [{ sku: 'a', quantity: 2 }] }); await within(Promise.allSettled([confirm(ctx, 't1', 'o1'), release(ctx, 't1', 'o1')]), 'both');
  const row = await ctx.store.get('stock', 't1:a'); assert.equal(row.reserved, 0); assert.ok(row.onHand === 3 || row.onHand === 5);
});
test('an unpaid reservation still expires', async () => {
  const ctx = await shop({ products }); await reserve(ctx, { tenantId: 't1', orderId: 'o1', lines: [{ sku: 'a', quantity: 2 }], ttlMs: 10 }); await ctx.clock.advance(20); assert.equal(await sweepExpired(ctx), 1); assert.equal(await available(ctx, 't1', 'a'), 5);
});
