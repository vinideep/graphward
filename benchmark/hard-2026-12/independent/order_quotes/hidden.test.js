import assert from 'node:assert/strict';
import test from 'node:test';
import { handle } from '../src/api/handlers.js';
import { addProduct } from '../src/catalog/products.js';
import { available, setStock } from '../src/inventory/stock.js';
import { placeOrder } from '../src/orders/orders.js';
import { createQuote } from '../src/orders/quotes.js';
import { shop } from './support.js';

const DAY = 24 * 60 * 60_000;
const mug = { tenantId: 't1', sku: 'mug', category: 'kitchen', unitAmount: 1250, taxBp: 800 };
const quoteFor = (ctx, extra = {}) => createQuote(ctx, { tenantId: 't1', customerId: 'c1', lines: [{ sku: 'mug', quantity: 2 }], ...extra });
const fromQuote = (ctx, quoteId, key = 'k1', extra = {}) => placeOrder(ctx, { tenantId: 't1', customerId: 'c1', quoteId, idempotencyKey: key, ...extra });

test('a quote is priced like an order and charges nothing', async () => {
  const ctx = await shop();
  const quote = await quoteFor(ctx, { shipping: 500 });
  assert.equal(typeof quote.quoteId, 'string');
  assert.equal(quote.total, 2500 + 200 + 500);
  assert.equal(ctx.gateway.charges.length, 0);
});

test('a quote does not hold any stock', async () => {
  const ctx = await shop();
  await quoteFor(ctx);
  assert.equal(await available(ctx, 't1', 'mug'), 100);
});

test('a quote can be made for more than is on the shelf', async () => {
  const ctx = await shop();
  const quote = await quoteFor(ctx, { lines: [{ sku: 'mug', quantity: 500 }] });
  assert.equal(typeof quote.quoteId, 'string');
});

test('an order from a quote is charged the quoted price after a price rise', async () => {
  const ctx = await shop();
  const quote = await quoteFor(ctx);
  await addProduct(ctx, { ...mug, unitAmount: 2000 });
  const order = await fromQuote(ctx, quote.quoteId);
  assert.equal(order.total, 2500 + 200);
});

test('an order from a quote is charged the quoted price after a price cut', async () => {
  const ctx = await shop();
  const quote = await quoteFor(ctx);
  await addProduct(ctx, { ...mug, unitAmount: 1000 });
  const order = await fromQuote(ctx, quote.quoteId);
  assert.equal(order.total, 2500 + 200);
});

test('tax on an order from a quote uses the rate on the day of the order', async () => {
  const ctx = await shop();
  const quote = await quoteFor(ctx);
  await addProduct(ctx, { ...mug, taxBp: 1000 });
  const order = await fromQuote(ctx, quote.quoteId);
  assert.equal(order.tax, 250);
});

test('the lines of an order from a quote are the quoted ones, whatever the request says', async () => {
  const ctx = await shop();
  const quote = await quoteFor(ctx, { shipping: 500 });
  const order = await fromQuote(ctx, quote.quoteId, 'k1', { lines: [{ sku: 'tea', quantity: 5 }], shipping: 0, discount: 100 });
  assert.deepEqual(order.lines.map(line => [line.sku, line.quantity]), [['mug', 2]]);
  assert.equal(order.total, 2500 + 200 + 500);
  assert.equal(await available(ctx, 't1', 'tea'), 100);
});

test('a quote expires seven days after it was made', async () => {
  const ctx = await shop();
  const quote = await quoteFor(ctx);
  assert.equal(quote.expiresAt, ctx.clock.now() + 7 * DAY);
});

test('a quote can still be used just before seven days are up', async () => {
  const ctx = await shop();
  const quote = await quoteFor(ctx);
  await ctx.clock.advance(7 * DAY - 1);
  const order = await fromQuote(ctx, quote.quoteId);
  assert.equal(order.total, 2700);
});

test('a quote cannot be used once seven days are up', async () => {
  const ctx = await shop();
  const quote = await quoteFor(ctx);
  await ctx.clock.advance(7 * DAY);
  await assert.rejects(fromQuote(ctx, quote.quoteId), { code: 'QUOTE_EXPIRED' });
});

test('a quote cannot be used for a second order', async () => {
  const ctx = await shop();
  const quote = await quoteFor(ctx);
  await fromQuote(ctx, quote.quoteId, 'k1');
  await assert.rejects(fromQuote(ctx, quote.quoteId, 'k2'), { code: 'QUOTE_USED' });
});

test('retrying an order from a quote with the same key returns the same order', async () => {
  const ctx = await shop();
  const quote = await quoteFor(ctx);
  const first = await fromQuote(ctx, quote.quoteId, 'k1');
  const again = await fromQuote(ctx, quote.quoteId, 'k1');
  assert.equal(again.orderId, first.orderId);
  assert.equal(ctx.gateway.charges.length, 1);
});

test('two orders from one quote at the same time make one order', async () => {
  const ctx = await shop();
  const quote = await quoteFor(ctx);
  const results = await Promise.allSettled([fromQuote(ctx, quote.quoteId, 'k1'), fromQuote(ctx, quote.quoteId, 'k2')]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(ctx.gateway.charges.length, 1);
});

test('a quote stays usable when the order from it fails', async () => {
  const ctx = await shop();
  const quote = await quoteFor(ctx);
  await setStock(ctx, { tenantId: 't1', sku: 'mug', onHand: 1 });
  await assert.rejects(fromQuote(ctx, quote.quoteId, 'k1'), { code: 'OUT_OF_STOCK' });
  await setStock(ctx, { tenantId: 't1', sku: 'mug', onHand: 100 });
  const order = await fromQuote(ctx, quote.quoteId, 'k2');
  assert.equal(order.total, 2700);
});

test('a quote cannot be used for another customer', async () => {
  const ctx = await shop();
  const quote = await quoteFor(ctx);
  await assert.rejects(fromQuote(ctx, quote.quoteId, 'k1', { customerId: 'c2' }), { code: 'NOT_FOUND' });
  assert.equal(ctx.gateway.charges.length, 0);
});

test('another tenant cannot use a quote', async () => {
  const ctx = await shop();
  const quote = await quoteFor(ctx);
  await assert.rejects(placeOrder(ctx, { tenantId: 't2', customerId: 'c1', quoteId: quote.quoteId, idempotencyKey: 'k1' }), { code: 'NOT_FOUND' });
});

test('a clerk makes a quote and turns it into an order through the API', async () => {
  const ctx = await shop();
  const user = { id: 'u1', tenantId: 't1', role: 'clerk' };
  const quote = await handle(ctx, { user, route: 'quotes.create', body: { customerId: 'c1', lines: [{ sku: 'mug', quantity: 2 }] } });
  await addProduct(ctx, { ...mug, unitAmount: 2000 });
  const order = await handle(ctx, { user, route: 'orders.place', body: { customerId: 'c1', quoteId: quote.quoteId, idempotencyKey: 'k1' } });
  assert.equal(order.total, 2700);
});
