import { getProduct } from '../catalog/products.js';
import { confirm, release, reserve, startPayment } from '../inventory/stock.js';
import { fail } from '../lib/errors.js';
import { once } from '../lib/idempotency.js';
import { allocate, percentOf, sum } from '../lib/money.js';
import { getQuote, markQuoteUsed, quoteLock } from './quotes.js';

/** Prices the lines: the order's discount is spread over them, and tax is on what is left. */
export function priceLines(items, discount) {
  const gross = items.map(item => item.product.unitAmount * item.quantity);
  const shares = allocate(discount, gross);
  return items.map(({ product, quantity }, index) => {
    const net = gross[index] - shares[index];
    return { sku: product.sku, category: product.category, quantity, gross: gross[index], discount: shares[index], net, tax: percentOf(net, product.taxBp) };
  });
}

/** Checks and prices a request. `prices` maps a sku to a unit amount that replaces the catalog's. */
export async function priceRequest(ctx, tenantId, { currency, lines, discount, shipping }, prices = new Map()) {
  if (!lines?.length || lines.some(line => !Number.isInteger(line.quantity) || line.quantity < 1)) fail('BAD_ORDER', 'An order needs lines with whole quantities');
  if (new Set(lines.map(line => line.sku)).size !== lines.length) fail('BAD_ORDER', 'List each product once');
  const items = [];
  for (const { sku, quantity } of lines) {
    const product = await getProduct(ctx, tenantId, sku);
    if (product.currency !== currency) fail('CURRENCY_MISMATCH', `${sku} is sold in ${product.currency}`);
    items.push({ product: prices.has(sku) ? { ...product, unitAmount: prices.get(sku) } : product, quantity });
  }
  const gross = sum(items.map(item => item.product.unitAmount * item.quantity));
  if (!Number.isInteger(discount) || discount < 0 || discount > gross) fail('BAD_DISCOUNT', 'The discount is between zero and the value of the goods');
  const priced = priceLines(items, discount);
  const tax = sum(priced.map(line => line.tax));
  const total = sum(priced.map(line => line.net)) + tax + shipping;
  return { items, priced, tax, total };
}

async function place(ctx, { tenantId, customerId, currency, lines, discount, shipping, actor, prices, quoteId }) {
  const { priced, tax, total } = await priceRequest(ctx, tenantId, { currency, lines, discount, shipping }, prices);

  const orderId = ctx.nextId('ord');
  await reserve(ctx, { tenantId, orderId, lines });
  let payment;
  try {
    await startPayment(ctx, tenantId, orderId);
    payment = await ctx.gateway.charge({ reference: orderId, amount: total, currency });
  } catch (error) {
    await release(ctx, tenantId, orderId);
    throw error;
  }
  await confirm(ctx, tenantId, orderId);

  const order = { orderId, tenantId, customerId, currency, lines: priced, discount, shipping, tax, total, paymentId: payment.id, status: 'placed', placedAt: ctx.clock.now(), ...(quoteId ? { quoteId } : {}) };
  await ctx.store.put('orders', orderId, order);
  await ctx.ledger.post({
    tenantId, reference: orderId, currency,
    entries: [
      { account: 'cash', amount: total },
      { account: 'revenue', amount: -sum(priced.map(line => line.net)) },
      { account: 'tax', amount: -tax },
      { account: 'shipping', amount: -shipping },
    ],
  });
  ctx.log.append(tenantId, 'order.placed', {
    orderId, customerId, currency,
    lines: priced.map(({ sku, category, quantity, gross: lineGross, tax: lineTax }) => ({ sku, category, quantity, gross: lineGross, tax: lineTax })),
    discount, shipping, total,
  });
  await ctx.audit.record({ tenantId, actor, action: 'order.placed', subject: orderId, details: { total, currency } });
  return order;
}

/** Places an order from a quote: its lines and prices, today's tax. */
function placeFromQuote(ctx, { tenantId, customerId, quoteId, actor, request }) {
  return ctx.locks.withLocks([quoteLock(tenantId, quoteId)], async () => {
    const quote = await getQuote(ctx, tenantId, quoteId);
    if (quote.customerId !== customerId) fail('NOT_FOUND', `No quote ${quoteId}`);
    if (quote.status === 'used') fail('QUOTE_USED', `Quote ${quoteId} was already used`);
    if (ctx.clock.now() >= quote.expiresAt) fail('QUOTE_EXPIRED', `Quote ${quoteId} has expired`);
    const order = await place(ctx, {
      tenantId, customerId, actor, quoteId,
      currency: quote.currency,
      lines: request.lines ?? quote.lines.map(({ sku, quantity }) => ({ sku, quantity })),
      discount: request.discount || quote.discount,
      shipping: request.shipping || quote.shipping,
      prices: new Map(quote.lines.map(line => [line.sku, line.unitAmount])),
    });
    await markQuoteUsed(ctx, quote, order.orderId);
    return order;
  });
}

/** Prices, reserves, charges and books an order. */
export async function placeOrder(ctx, { tenantId, customerId, currency = 'USD', lines, discount = 0, shipping = 0, quoteId, idempotencyKey, actor }) {
  const request = { customerId, currency, lines, discount, shipping, quoteId };
  return once(ctx, { tenantId, operation: 'order.place', key: idempotencyKey, request }, () => (quoteId
    ? placeFromQuote(ctx, { tenantId, customerId, quoteId, actor, request: { currency, lines, discount, shipping } })
    : place(ctx, { tenantId, customerId, currency, lines, discount, shipping, actor })));
}

export async function getOrder(ctx, tenantId, orderId) {
  const order = await ctx.store.get('orders', orderId);
  if (!order || order.tenantId !== tenantId) fail('NOT_FOUND', `No order ${orderId}`);
  return order;
}
