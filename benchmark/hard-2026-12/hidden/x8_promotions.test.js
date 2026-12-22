import assert from 'node:assert/strict';
import test from 'node:test';
import { bestPromotions } from '../src/pricing/promotions.js';

const line = (sku, unitAmount, quantity = 1, category = 'other') => ({ sku, category, unitAmount, quantity });
// Most tests look at what was chosen and how much it takes off. What is left per line has tests of its
// own, so that reading `lines` differently does not fail everything.
const best = (cart, promotions) => { const { applied, discount } = bestPromotions(cart, promotions); return { applied, discount }; };
const left = (cart, promotions) => { const { discount, lines } = bestPromotions(cart, promotions); assert.equal(cart.reduce((total, item) => total + item.unitAmount * item.quantity, 0) - discount, lines.reduce((a, b) => a + b, 0), 'lines + discount = cart'); return lines; };
const percent = (id, basisPoints, extra = {}) => ({ id, type: 'order_percent', basisPoints, ...extra });
const amount = (id, value, extra = {}) => ({ id, type: 'order_amount', amount: value, ...extra });
const category = (id, name, basisPoints, extra = {}) => ({ id, type: 'category_percent', category: name, basisPoints, ...extra });
const free = (id, sku, buy, count, extra = {}) => ({ id, type: 'buy_x_get_y', sku, buy, free: count, ...extra });

test('buy x get y counts whole groups', () => {
  assert.equal(best([line('a', 100, 7)], [free('f', 'a', 2, 1)]).discount, 200); assert.equal(best([line('a', 100, 10)], [free('f', 'a', 3, 2)]).discount, 400); assert.equal(best([line('a', 100, 4)], [free('f', 'a', 3, 2)]).discount, 0);
});
test('a category percentage is rounded per line', () => assert.deepEqual(best([line('a', 5, 1, 'x'), line('b', 5, 1, 'x'), line('c', 5)], [category('c', 'x', 1000)]), { applied: ['c'], discount: 2 }));
test('each promotion works on what the earlier ones left', () => {
  assert.deepEqual(best([line('a', 1000, 2, 'x')], [amount('z', 100), percent('p', 1000), category('c', 'x', 5000), free('f', 'a', 1, 1)]), { applied: ['f', 'c', 'p', 'z'], discount: 1650 });
});
test('within a type they go by id', () => { const { applied, discount } = best([line('a', 999)], [percent('p2', 1500), percent('p1', 3300)]); assert.deepEqual(applied, ['p1', 'p2']); assert.equal(discount, 430); });
test('the minimum spend is checked when its turn comes', () => {
  assert.deepEqual(best([line('a', 1000)], [percent('p', 1000), amount('m', 300, { minSpend: 950 })]).applied, ['m']); assert.deepEqual(best([line('a', 1000)], [percent('p', 500), amount('m', 300, { minSpend: 950 })]).applied, ['p', 'm']);
  assert.equal(best([line('a', 1000)], [amount('m', 300, { minSpend: 1001 })]).discount, 0);
});
test('a big promotion can lose to several small ones', () => assert.deepEqual(best([line('a', 1000, 1, 'x'), line('b', 1000)], [percent('big', 2500, { exclusive: true }), category('c', 'x', 3000), amount('m', 250)]).applied, ['c', 'm']));
test('an exclusive promotion stands alone', () => assert.deepEqual(best([line('a', 1000)], [percent('big', 4000, { exclusive: true }), amount('m', 300)]), { applied: ['big'], discount: 400 }));
test('one promotion per group', () => assert.deepEqual(best([line('a', 1000)], [percent('p', 1000, { group: 'g' }), amount('m', 99, { group: 'g' }), amount('n', 50)]).applied, ['p', 'n']));
test('a cap limits the promotion', () => { assert.equal(best([line('a', 1000), line('b', 3000)], [percent('p', 5000, { maxDiscount: 101 })]).discount, 101); assert.equal(best([line('a', 1000, 1, 'x'), line('b', 3000, 1, 'x')], [category('c', 'x', 5000, { maxDiscount: 101 })]).discount, 101); });
test('a capped discount is spread over the lines', () => {
  assert.deepEqual(left([line('a', 1000), line('b', 3000)], [percent('p', 5000, { maxDiscount: 101 })]), [975, 2924]);
  assert.deepEqual(left([line('a', 1000, 1, 'x'), line('b', 3000, 1, 'x'), line('c', 9)], [category('c', 'x', 5000, { maxDiscount: 101 })]), [975, 2924, 9]);
});
test('never below zero', () => { assert.deepEqual(best([line('a', 100), line('b', 50)], [amount('m', 500)]), { applied: ['m'], discount: 150 }); assert.equal(best([line('a', 100, 2)], [free('f', 'a', 1, 1), free('g', 'a', 0, 2)]).discount, 200); });
test('order discounts are spread by what is left', () => assert.deepEqual(left([line('a', 1000, 1, 'x'), line('b', 1000)], [category('c', 'x', 5000), amount('m', 100)]), [467, 933]));
test('on a tie the fewest promotions win, then the first ids', () => {
  assert.deepEqual(best([line('a', 100)], [amount('b', 50), amount('c', 50), amount('a', 100)]).applied, ['a']); assert.deepEqual(best([line('a', 100)], [amount('b', 50), amount('c', 50), amount('z', 100)]).applied, ['z']); assert.deepEqual(best([line('a', 1000)], [amount('b', 50, { group: 'g' }), percent('c', 500, { group: 'g' })]).applied, ['b']);
  assert.deepEqual(best([line('a', 1000)], [amount('a', 50, { group: 'g' }), percent('z', 500, { group: 'g' }), amount('q', 10)]).applied, ['a', 'q']);
});
test('a promotion that takes nothing off is not listed', () => assert.deepEqual(best([line('a', 100)], [category('c', 'x', 5000), free('f', 'a', 1, 1), amount('m', 10)]).applied, ['m']));
test('an empty cart or no promotions', () => { assert.deepEqual(best([], [amount('m', 10)]), { applied: [], discount: 0 }); assert.deepEqual(best([line('a', 5)], []), { applied: [], discount: 0 }); });
test('fifteen promotions are decided within a second', () => {
  const cart = Array.from({ length: 8 }, (_, i) => line(`s${i}`, 1000 + i * 37, 1 + (i % 3), `c${i % 3}`)); const promotions = Array.from({ length: 15 }, (_, i) => [category, percent, amount][i % 3] === category ? category(`p${i}`, `c${i % 3}`, 300 + i) : i % 3 === 1 ? percent(`p${i}`, 200 + i, { minSpend: 9000 + i * 300 }) : amount(`p${i}`, 100 + i, { minSpend: 8000 + i * 400 }));
  const started = performance.now(); const { discount } = best(cart, promotions); assert.ok(performance.now() - started < 1000); assert.ok(discount > 0);
});
test('the arguments are left as they were', () => { const cart = [line('a', 1000, 2, 'x')], promotions = [percent('p2', 100), percent('p1', 200)]; const copy = structuredClone([cart, promotions]); best(cart, promotions); assert.deepEqual([cart, promotions], copy); });
