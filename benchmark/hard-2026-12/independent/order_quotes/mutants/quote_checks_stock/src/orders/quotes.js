import { available } from '../inventory/stock.js';
import { fail } from '../lib/errors.js';
import { priceRequest } from './orders.js';

/** How long a quote can be turned into an order. */
export const QUOTE_TTL_MS = 7 * 24 * 60 * 60_000;

const rowId = (tenantId, quoteId) => `${tenantId}:${quoteId}`;
export const quoteLock = (tenantId, quoteId) => `quote:${tenantId}:${quoteId}`;

/** Prices a basket for a customer without holding stock or charging anything. */
export async function createQuote(ctx, { tenantId, customerId, currency = 'USD', lines, discount = 0, shipping = 0, actor }) {
  const { items, tax, total } = await priceRequest(ctx, tenantId, { currency, lines, discount, shipping });
  for (const { sku, quantity } of lines) if (await available(ctx, tenantId, sku) < quantity) fail('OUT_OF_STOCK', `Not enough ${sku}`, { sku });
  const quoteId = ctx.nextId('quo');
  const createdAt = ctx.clock.now();
  const quote = {
    quoteId, tenantId, customerId, currency,
    lines: items.map(({ product, quantity }) => ({ sku: product.sku, quantity, unitAmount: product.unitAmount })),
    discount, shipping, tax, total,
    status: 'open', createdAt, expiresAt: createdAt + QUOTE_TTL_MS,
  };
  await ctx.store.put('quotes', rowId(tenantId, quoteId), quote);
  await ctx.audit.record({ tenantId, actor, action: 'quote.created', subject: quoteId, details: { total, currency } });
  return quote;
}

export async function getQuote(ctx, tenantId, quoteId) {
  return (await ctx.store.get('quotes', rowId(tenantId, quoteId))) ?? fail('NOT_FOUND', `No quote ${quoteId}`);
}

export async function markQuoteUsed(ctx, quote, orderId) {
  await ctx.store.put('quotes', rowId(quote.tenantId, quote.quoteId), { ...quote, status: 'used', orderId });
}
