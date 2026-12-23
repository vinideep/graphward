import assert from 'node:assert/strict';
import test from 'node:test';
import { billSubscription } from '../src/billing/invoices.js';
import { createQueue } from '../src/jobs/queue.js';
import { fakeClock } from '../src/lib/clock.js';
import { bestPromotions } from '../src/pricing/promotions.js';
import { compileFilter } from '../src/search/filter.js';

test('a filter compares fields', () => {
  const matches = compileFilter("status = 'placed' AND total = 1200");
  assert.equal(matches({ status: 'placed', total: 1200 }), true);
  assert.equal(matches({ status: 'refunded', total: 1200 }), false);
  assert.throws(() => compileFilter('status ='), { code: 'BAD_FILTER' });
});
test('jobs run in order and report their result', async () => {
  const queue = createQueue({ clock: fakeClock() });
  const seen = [];
  const first = queue.add({ id: 'a', run: async () => { seen.push('a'); return 1; } });
  queue.add({ id: 'b', run: async () => { seen.push('b'); } });
  assert.equal(await first, 1);
  await queue.drain();
  assert.deepEqual(seen, ['a', 'b']);
});
test('a subscription is billed every month', () => {
  const [first, second] = billSubscription({ anchor: '2026-01-10', currency: 'USD', taxBp: 1000, items: [{ id: 'seat', unitAmount: 1500, quantity: 2 }] }, 1);
  assert.equal(first.total, 3300);
  assert.equal(second.start, '2026-02-10');
});
test('an order percentage is taken off', () => {
  const result = bestPromotions([{ sku: 'a', unitAmount: 1000, quantity: 2 }], [{ id: 'p20', type: 'order_percent', basisPoints: 2000 }]);
  assert.deepEqual(result.applied, ['p20']);
  assert.equal(result.discount, 400);
});
