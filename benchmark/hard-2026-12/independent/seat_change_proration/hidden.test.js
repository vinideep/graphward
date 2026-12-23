import assert from 'node:assert/strict';
import test from 'node:test';
import { billSubscription } from '../src/billing/invoices.js';

const subscription = ({ anchor = '2026-04-01', unitAmount = 3000, quantity = 1, taxBp = 0, changes = [] } = {}) => ({
  anchor, currency: 'USD', taxBp, items: [{ id: 'seat', unitAmount, quantity }], changes,
});
const ofKind = (invoice, kind) => invoice.lines.filter(line => line.kind === kind);
const prorationLines = invoice => invoice.lines.filter(line => line.kind === 'credit' || line.kind === 'charge');
/** Lines of one kind on any invoice, so that where they land is checked only by the tests about that. */
const anyOfKind = (invoices, kind) => invoices.flatMap(invoice => ofKind(invoice, kind));

test('the invoice of the period a change falls in has no proration lines', () => {
  const [april] = billSubscription(subscription({ changes: [{ itemId: 'seat', quantity: 2, on: '2026-04-21' }] }), 1);
  assert.deepEqual(prorationLines(april), []);
});

test('the proration of a change is on the next period\'s invoice', () => {
  const [, may] = billSubscription(subscription({ changes: [{ itemId: 'seat', quantity: 2, on: '2026-04-21' }] }), 1);
  assert.ok(prorationLines(may).length > 0);
  assert.ok(prorationLines(may).every(line => line.itemId === 'seat'));
});

test('an increase gives a negative credit line and a positive charge line', () => {
  const invoices = billSubscription(subscription({ changes: [{ itemId: 'seat', quantity: 2, on: '2026-04-21' }] }), 1);
  assert.equal(anyOfKind(invoices, 'credit').length, 1);
  assert.equal(anyOfKind(invoices, 'charge').length, 1);
  assert.ok(anyOfKind(invoices, 'credit')[0].amount < 0);
  assert.ok(anyOfKind(invoices, 'charge')[0].amount > 0);
});

test('a decrease also gives both a credit line and a charge line', () => {
  const invoices = billSubscription(subscription({ quantity: 2, changes: [{ itemId: 'seat', quantity: 1, on: '2026-04-21' }] }), 1);
  assert.equal(anyOfKind(invoices, 'credit').length, 1);
  assert.equal(anyOfKind(invoices, 'charge').length, 1);
  assert.ok(anyOfKind(invoices, 'credit')[0].amount < 0);
  assert.ok(anyOfKind(invoices, 'charge')[0].amount > 0);
});

test('proration lines run from the change date to the end of its period', () => {
  const invoices = billSubscription(subscription({ changes: [{ itemId: 'seat', quantity: 2, on: '2026-04-21' }] }), 1);
  const lines = invoices.flatMap(prorationLines);
  assert.ok(lines.length > 0);
  for (const line of lines) {
    assert.equal(line.from, '2026-04-21');
    assert.equal(line.to, '2026-05-01');
  }
});

test('the credit is the old quantity for the days left of the period', () => {
  const invoices = billSubscription(subscription({ quantity: 2, changes: [{ itemId: 'seat', quantity: 3, on: '2026-04-21' }] }), 1);
  assert.deepEqual(anyOfKind(invoices, 'credit').map(line => line.amount), [-2000]);
});

test('the charge is the new quantity for the days left of the period', () => {
  const invoices = billSubscription(subscription({ quantity: 2, changes: [{ itemId: 'seat', quantity: 3, on: '2026-04-21' }] }), 1);
  assert.deepEqual(anyOfKind(invoices, 'charge').map(line => line.amount), [3000]);
});

test('proration uses the real number of days in February', () => {
  const invoices = billSubscription(subscription({ anchor: '2026-02-01', unitAmount: 2800, changes: [{ itemId: 'seat', quantity: 2, on: '2026-02-15' }] }), 1);
  assert.deepEqual(anyOfKind(invoices, 'credit').map(line => line.amount), [-1400]);
  assert.deepEqual(anyOfKind(invoices, 'charge').map(line => line.amount), [2800]);
});

test('half a minor unit is rounded away from zero on credits and charges', () => {
  const invoices = billSubscription(subscription({ unitAmount: 101, changes: [{ itemId: 'seat', quantity: 3, on: '2026-04-16' }] }), 1);
  assert.deepEqual(anyOfKind(invoices, 'credit').map(line => line.amount), [-51]);
  assert.deepEqual(anyOfKind(invoices, 'charge').map(line => line.amount), [152]);
});

test('later periods bill the new quantity in full', () => {
  const [, may, june] = billSubscription(subscription({ changes: [{ itemId: 'seat', quantity: 2, on: '2026-04-21' }] }), 2);
  assert.deepEqual(ofKind(may, 'full').map(line => line.amount), [6000]);
  assert.deepEqual(ofKind(june, 'full').map(line => line.amount), [6000]);
});

test('a change on the first day of a period is not prorated', () => {
  const invoices = billSubscription(subscription({ changes: [{ itemId: 'seat', quantity: 2, on: '2026-05-01' }] }), 2);
  assert.deepEqual(invoices.flatMap(prorationLines), []);
});

test('a change on the first day of a period applies to that period\'s full line', () => {
  const [april, may] = billSubscription(subscription({ changes: [{ itemId: 'seat', quantity: 2, on: '2026-05-01' }] }), 1);
  assert.deepEqual(ofKind(april, 'full').map(line => line.amount), [3000]);
  assert.deepEqual(ofKind(may, 'full').map(line => line.amount), [6000]);
});

test('an item changed to quantity zero has no full line afterwards', () => {
  const [april, may, june] = billSubscription(subscription({ changes: [{ itemId: 'seat', quantity: 0, on: '2026-04-21' }] }), 2);
  assert.equal(ofKind(april, 'full').length, 1);
  assert.deepEqual(ofKind(may, 'full'), []);
  assert.deepEqual(ofKind(june, 'full'), []);
});

test('changes take effect in date order whatever their order in the list', () => {
  const [, may] = billSubscription(subscription({ changes: [
    { itemId: 'seat', quantity: 3, on: '2026-04-21' },
    { itemId: 'seat', quantity: 2, on: '2026-04-11' },
  ] }), 1);
  assert.deepEqual(ofKind(may, 'full').map(line => line.amount), [9000]);
});

test('the subtotal and tax include the proration lines', () => {
  const invoices = billSubscription(subscription({ taxBp: 1000, changes: [{ itemId: 'seat', quantity: 2, on: '2026-04-21' }] }), 1);
  const may = invoices.find(invoice => prorationLines(invoice).length > 0);
  assert.ok(may);
  const subtotal = may.lines.reduce((total, line) => total + line.amount, 0);
  assert.equal(may.subtotal, subtotal);
  assert.equal(may.tax, Math.round(subtotal / 10));
  assert.equal(may.total, may.subtotal + may.tax);
});

test('a change for an item not on the subscription is BAD_CHANGE', () => {
  assert.throws(() => billSubscription(subscription({ changes: [{ itemId: 'desk', quantity: 2, on: '2026-04-21' }] }), 1), { code: 'BAD_CHANGE' });
});

test('a change dated before the anchor is BAD_CHANGE', () => {
  assert.throws(() => billSubscription(subscription({ changes: [{ itemId: 'seat', quantity: 2, on: '2026-03-31' }] }), 1), { code: 'BAD_CHANGE' });
});
