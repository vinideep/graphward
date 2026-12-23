import { getProduct } from '../catalog/products.js';
import { confirm, release, reserve, startPayment } from '../inventory/stock.js';
import { fail } from '../lib/errors.js';
import { once } from '../lib/idempotency.js';
import { allocate, percentOf, sum } from '../lib/money.js';

/** Prices the lines: the order's discount is spread over them, and tax is on what is left. */
export function priceLines(items, discount) {
  const gross = items.map(item => item.product.unitAmount * item.quantity);
  const shares = allocate(discount, gross);
  return items.map(({ product, quantity }, index) => {
    const net = gross[index] - shares[index];
    return { sku: product.sku, category: product.category, quantity, gross: gross[index], discount: shares[index], net, tax: percentOf(net, product.taxBp) };
  });
}

/** Prices, reserves, charges and books an order. */
export async function placeOrder(ctx, { tenantId, customerId, currency = 'USD', lines, discount: single, discounts: listed, channel = 'web', shipping = 0, idempotencyKey, actor }) {
  if (single !== undefined && listed !== undefined) fail('BAD_DISCOUNT', 'Give either discount or discounts');
  const discounts = listed ?? (single ? [{ code: 'manual', amount: single }] : []);
  if (!Array.isArray(discounts) || discounts.some(item => !item?.code || !Number.isInteger(item.amount) || item.amount < 0)) fail('BAD_DISCOUNT', 'A discount has a code and a whole amount');
  if (!['web', 'shop', 'phone'].includes(channel)) fail('BAD_ORDER', `Unknown channel ${channel}`);
  const discount = sum(discounts.map(item => item.amount));
  const request = { customerId, currency, lines, discounts, channel, shipping };
  return once(ctx, { tenantId, operation: 'order.place', key: idempotencyKey, request }, async () => {
    if (!lines?.length || lines.some(line => !Number.isInteger(line.quantity) || line.quantity < 1)) fail('BAD_ORDER', 'An order needs lines with whole quantities');
    if (new Set(lines.map(line => line.sku)).size !== lines.length) fail('BAD_ORDER', 'List each product once');
    const items = [];
    for (const { sku, quantity } of lines) {
      const product = await getProduct(ctx, tenantId, sku);
      if (product.currency !== currency) fail('CURRENCY_MISMATCH', `${sku} is sold in ${product.currency}`);
      items.push({ product, quantity });
    }
    const gross = sum(items.map(item => item.product.unitAmount * item.quantity));
    if (!Number.isInteger(discount) || discount < 0 || discount > gross) fail('BAD_DISCOUNT', 'The discount is between zero and the value of the goods');
    const priced = priceLines(items, discount);
    const tax = sum(priced.map(line => line.tax));
    const total = sum(priced.map(line => line.net)) + tax + shipping;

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

    const order = { orderId, tenantId, customerId, currency, lines: priced, discount, discounts, channel, shipping, tax, total, paymentId: payment.id, status: 'placed', placedAt: ctx.clock.now() };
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
      discounts: discounts.map(({ code, amount }) => ({ code, amount })), channel, shipping, total,
    });
    await ctx.audit.record({ tenantId, actor, action: 'order.placed', subject: orderId, details: { total, currency } });
    return order;
  });
}

export async function getOrder(ctx, tenantId, orderId) {
  const order = await ctx.store.get('orders', orderId);
  if (!order || order.tenantId !== tenantId) fail('NOT_FOUND', `No order ${orderId}`);
  return order;
}
