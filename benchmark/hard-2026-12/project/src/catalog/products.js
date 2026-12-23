import { fail } from '../lib/errors.js';

export async function addProduct(ctx, { tenantId, sku, name = sku, category = 'other', unitAmount, currency = 'USD', taxBp = 0, actor }) {
  if (!Number.isInteger(unitAmount) || unitAmount < 0) fail('BAD_AMOUNT', 'unitAmount is a whole number of minor units');
  await ctx.store.put('products', `${tenantId}:${sku}`, { tenantId, sku, name, category, unitAmount, currency, taxBp });
  await ctx.audit.record({ tenantId, actor, action: 'product.added', subject: sku });
}

export async function getProduct(ctx, tenantId, sku) {
  return (await ctx.store.get('products', `${tenantId}:${sku}`)) ?? fail('NOT_FOUND', `No product ${sku}`);
}
