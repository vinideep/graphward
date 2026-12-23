import { createApp } from '../src/app.js';
import { addProduct } from '../src/catalog/products.js';
import { setStock } from '../src/inventory/stock.js';
import { fakeClock } from '../src/lib/clock.js';

/** A payment provider that remembers what it was asked to do. */
export function fakeGateway() {
  let ids = 0;
  const gateway = {
    charges: [], refunds: [],
    async charge(request) { await new Promise(resolve => setImmediate(resolve)); gateway.charges.push(request); return { id: `pay_${++ids}` }; },
    async refund(request) { await new Promise(resolve => setImmediate(resolve)); gateway.refunds.push(request); return { id: `rfd_${++ids}` }; },
  };
  return gateway;
}

/** A shop with a few products in stock. */
export async function shop({ tenantId = 't1', clock = fakeClock(), gateway = fakeGateway(), products } = {}) {
  const ctx = createApp({ clock, gateway });
  for (const { onHand = 100, ...product } of products ?? [
    { sku: 'mug', category: 'kitchen', unitAmount: 1250, taxBp: 800 },
    { sku: 'tea', category: 'food', unitAmount: 499, taxBp: 0 },
    { sku: 'pen', category: 'office', unitAmount: 333, taxBp: 825 },
  ]) {
    await addProduct(ctx, { tenantId, ...product });
    await setStock(ctx, { tenantId, sku: product.sku, onHand });
  }
  return ctx;
}
