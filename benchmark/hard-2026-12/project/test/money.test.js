import assert from 'node:assert/strict';
import test from 'node:test';
import { allocate, format, percentOf } from '../src/lib/money.js';

test('allocate keeps the total', () => {
  assert.deepEqual(allocate(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(allocate(1000, [500, 300, 200]), [500, 300, 200]);
});
test('percentOf rounds to a whole unit', () => {
  assert.equal(percentOf(999, 825), 82);
  assert.equal(percentOf(1250, 800), 100);
});
test('format knows the currency', () => {
  assert.equal(format(1234, 'USD'), '12.34 USD');
  assert.equal(format(1234, 'JPY'), '1234 JPY');
});
