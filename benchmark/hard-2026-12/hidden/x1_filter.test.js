import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFilter } from '../src/search/filter.js';
import { placeOrder } from '../src/orders/orders.js';
import { searchOrders } from '../src/search/search.js';
import { shop } from './support.js';

const is = (filter, row, expected) => assert.equal(compileFilter(filter)(row), expected, `${filter} on ${JSON.stringify(row)}`);
const badAt = (filter, position) => assert.throws(() => compileFilter(filter), error => { assert.equal(error.code, 'BAD_FILTER', filter); assert.equal(error.position, position, `${filter}: position`); return true; });

test('every comparison works on numbers and strings', () => {
  is('a < 2', { a: 1 }, true); is('a <= 1', { a: 1 }, true); is('a > -1.5', { a: -1 }, true); is('a >= 2', { a: 1 }, false); is('a != 2', { a: 1 }, true);
  is("a > 'abc'", { a: 'abd' }, true); is("a = 'it''s'", { a: "it's" }, true); is('a=1', { a: 1 }, true); is('a = TRUE', { a: true }, true); is('a = false', { a: true }, false);
});
test('AND binds tighter than OR, NOT tighter than AND', () => {
  is('a = 1 OR b = 1 AND c = 1', { a: 1, b: 0, c: 0 }, true); is('(a = 1 OR b = 1) AND c = 1', { a: 1, b: 0, c: 0 }, false);
  is('NOT a = 1 AND b = 1', { a: 0, b: 0 }, false); is('NOT (a = 1 AND b = 1)', { a: 0, b: 0 }, true); is('NOT NOT a = 1', { a: 1 }, true);
});
test('the AND of BETWEEN is not a conjunction', () => {
  is('a BETWEEN 1 AND 3 AND b = 1', { a: 3, b: 1 }, true); is('a BETWEEN 1 AND 3 AND b = 1', { a: 3, b: 0 }, false);
  is('a NOT BETWEEN 1 AND 3 OR b = 1', { a: 4, b: 0 }, true); is('a NOT BETWEEN 1 AND 3', { a: 1 }, false);
});
test('IN takes a list', () => { is("a IN ('x', 'y')", { a: 'y' }, true); is("a NOT IN ('x', 'y')", { a: 'z' }, true); is('a in (1,2)', { a: 3 }, false); });
test('LIKE has two wildcards and takes the rest literally', () => {
  is("a LIKE 'a%c'", { a: 'abbc' }, true); is("a LIKE 'a_c'", { a: 'abbc' }, false); is("a LIKE 'a.c'", { a: 'abc' }, false); is("a LIKE '%(1)%'", { a: 'x (1) y' }, true);
  is("a LIKE 'A%'", { a: 'abc' }, false); is("a NOT LIKE 'a%'", { a: 'b' }, true); is("a LIKE 'b'", { a: 'abc' }, false);
});
test('LIKE matches across line breaks', () => is("a LIKE 'x%y'", { a: 'x\ny' }, true));
test('a comparison with NULL is never true, nor is its opposite', () => {
  is('a = NULL', {}, false); is('a != NULL', { a: 1 }, false); is('a != 1', {}, false); is('NOT a = 1', {}, false); is('NOT (a > 1)', { a: null }, false);
  is("a NOT LIKE 'x%'", {}, false); is('a NOT BETWEEN 1 AND 2', {}, false);
});
test('unknown combines as in SQL', () => {
  is('a = 1 OR b = 1', { b: 1 }, true); is('NOT (a = 1 AND b = 1)', { b: 0 }, true); is('NOT (a = 1 OR b = 1)', { b: 0 }, false); is('NOT (a = 1 AND b = 1)', { b: 1 }, false);
});
test('NULL inside IN and BETWEEN', () => {
  is('a IN (1, NULL)', { a: 1 }, true); is('a NOT IN (1, NULL)', { a: 2 }, false); is('NOT a IN (1, NULL)', { a: 2 }, false); is('a NOT BETWEEN 5 AND NULL', { a: 1 }, true); is('a NOT BETWEEN NULL AND 5', { a: 1 }, false);
});
test('IS NULL and IS NOT NULL', () => { is('a IS NULL', {}, true); is('a IS NULL', { a: 0 }, false); is('a is not null', { a: '' }, true); is('NOT a IS NULL', { a: 1 }, true); });
test('different types never match, nor does the opposite', () => { is("a = '1'", { a: 1 }, false); is("a != '1'", { a: 1 }, false); is("NOT a = '1'", { a: 1 }, false); is('a < 5', { a: '1' }, false); is("a NOT IN ('x')", { a: 1 }, false); });
test('dotted paths; a missing step is NULL', () => {
  is("customer.tier = 'gold'", { customer: { tier: 'gold' } }, true); is('customer.tier IS NULL', { customer: null }, true); is('a.b.c IS NULL', {}, true); is('a.b = 1', { a: 5 }, false);
});
test('words that only start like a keyword are fields; field names keep their case', () => { is('notes = 1', { notes: 1 }, true); is('order_id = 1 and android = 2', { order_id: 1, android: 2 }, true); is('Inside = 1', { Inside: 1 }, true); is('A = 1', { a: 1 }, false); });
test('keywords inside strings are text', () => { is("a = 'x AND y'", { a: 'x AND y' }, true); is("a = 'NULL'", { a: 'NULL' }, true); is("a = ' OR '", { a: ' OR ' }, true); });
test('names every object inherits are not fields', () => { is('constructor IS NULL', {}, true); is('toString IS NOT NULL', {}, false); });
test('an error names the place', () => { badAt('status =', 8); badAt('(a = 1', 6); badAt('a = 1 b = 2', 6); badAt('a = 1)', 5); badAt('a IN ()', 6); badAt('a = 1 AND', 9); badAt('= 1', 0); });
test('an unfinished string or a strange character is an error at its start', () => { badAt("a = 'x", 4); badAt('a = 1 AND b # 2', 12); badAt('a ! 1', 2); });
test('blank text matches everything', () => { is('', { a: 1 }, true); is('   ', {}, true); });
test('order search uses it', async () => {
  const ctx = await shop();
  for (const [key, quantity] of [['a', 1], ['b', 5]]) await placeOrder(ctx, { tenantId: 't1', customerId: `c-${key}`, lines: [{ sku: 'tea', quantity }], idempotencyKey: key });
  assert.deepEqual((await searchOrders(ctx, 't1', "total > 1000 AND customerId LIKE 'c-%'")).map(order => order.customerId), ['c-b']);
});
