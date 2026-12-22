import assert from 'node:assert/strict';
import test from 'node:test';
import { billSubscription as solution } from '../src/billing/invoices.js';

// The short ticket does not say where `changes`, `interval` and `credit` go. They are given both as part of
// the subscription and as a third argument, so either reading works.
const billSubscription = (subscription, through) => {
  const { changes, interval, credit } = subscription;
  return solution(subscription, through, Object.fromEntries(Object.entries({ changes, interval, credit }).filter(([, value]) => value !== undefined)));
};

const bill = (extra, through = 0) => billSubscription({ anchor: '2026-04-01', currency: 'USD', taxBp: 0, items: [{ id: 'seat', unitAmount: 3000, quantity: 1 }], ...extra }, through);
const brief = invoice => invoice.lines.map(line => [line.itemId, line.kind, line.from, line.to, line.amount]);
const change = (date, unitAmount, quantity = 1, itemId = 'seat') => ({ date, itemId, unitAmount, quantity });

test('month ends come from the anchor, not from the month before', () => {
  assert.deepEqual(bill({ anchor: '2026-01-31' }, 4).map(i => [i.start, i.end]), [['2026-01-31', '2026-02-28'], ['2026-02-28', '2026-03-31'], ['2026-03-31', '2026-04-30'], ['2026-04-30', '2026-05-31'], ['2026-05-31', '2026-06-30']]);
});
test('years, with a leap day', () => {
  assert.deepEqual(bill({ anchor: '2024-02-29', interval: 'year' }, 4).map(i => i.start), ['2024-02-29', '2025-02-28', '2026-02-28', '2027-02-28', '2028-02-29']);
});
test('an upgrade gives a credit and a charge for the days left', () => {
  const [first, second] = bill({ changes: [change('2026-04-11', 6000)] }, 1);
  assert.deepEqual(brief(first), [['seat', 'full', '2026-04-01', '2026-05-01', 3000], ['seat', 'credit', '2026-04-11', '2026-05-01', -2000], ['seat', 'charge', '2026-04-11', '2026-05-01', 4000]]);
  assert.equal(first.total, 5000); assert.equal(second.total, 6000);
});
test('halves of a cent go up on both lines', () => {
  const [first] = bill({ items: [{ id: 'seat', unitAmount: 1005, quantity: 1 }], changes: [change('2026-04-16', 2001)] });
  assert.deepEqual(first.lines.map(line => line.amount), [1005, -503, 1001]);
});
test('a downgrade waits for the next period', () => {
  const [first, second] = bill({ changes: [change('2026-04-11', 1000)] }, 1);
  assert.deepEqual(first.lines.map(line => line.amount), [3000]); assert.deepEqual(second.lines.map(line => line.amount), [1000]);
});
test('a later change replaces a waiting downgrade', () => {
  const [first, second] = bill({ changes: [change('2026-04-11', 1000), change('2026-04-21', 6000)] }, 1);
  assert.deepEqual(first.lines.map(line => line.amount), [3000, -1000, 2000]); assert.equal(second.total, 6000);
});
test('while a downgrade waits, the current price is what counts', () => {
  const [first, second] = bill({ changes: [change('2026-04-11', 1000), change('2026-04-21', 2000)] }, 1);
  assert.deepEqual(first.lines.map(line => line.amount), [3000]); assert.equal(second.total, 2000);
});
test('two upgrades in one period build on each other', () => {
  const [first] = bill({ changes: [change('2026-04-21', 9000), change('2026-04-11', 6000)] });
  assert.deepEqual(first.lines.map(line => line.amount), [3000, -2000, 4000, -2000, 3000]);
});
test('of several changes on one day only the last counts', () => {
  const [first] = bill({ changes: [change('2026-04-11', 9000), change('2026-04-11', 6000)] });
  assert.deepEqual(first.lines.map(line => line.amount), [3000, -2000, 4000]);
  const [other, next] = bill({ changes: [change('2026-04-11', 9000), change('2026-04-11', 1000)] }, 1);
  assert.deepEqual(other.lines.map(line => line.amount), [3000]); assert.equal(next.total, 1000);
});
test('a change on the first day is part of the full charge, also a downgrade', () => {
  assert.deepEqual(brief(bill({ changes: [change('2026-04-01', 1000)] })[0]), [['seat', 'full', '2026-04-01', '2026-05-01', 1000]]);
  const [first, second] = bill({ changes: [change('2026-05-01', 1000)] }, 1); assert.equal(first.total, 3000); assert.deepEqual(brief(second), [['seat', 'full', '2026-05-01', '2026-06-01', 1000]]);
});
test('a change on the first day beats a downgrade that waited for it', () => {
  const [, second] = bill({ changes: [change('2026-04-11', 1000), change('2026-05-01', 7000)] }, 1); assert.deepEqual(second.lines.map(line => line.amount), [7000]);
});
test('a change before the anchor is in force from the start', () => assert.equal(bill({ changes: [change('2026-03-15', 1000)] })[0].total, 1000));
test('a new item is charged for the days left, a removed one goes at the next period', () => {
  const [first, second, third] = bill({ changes: [change('2026-04-16', 1500, 2, 'extra'), change('2026-05-10', 1500, 0, 'extra')] }, 2);
  assert.deepEqual(brief(first).slice(1), [['extra', 'charge', '2026-04-16', '2026-05-01', 1500]]); assert.deepEqual(second.lines.map(line => line.amount), [3000, 3000]);
  assert.deepEqual(brief(third).map(line => line[0]), ['seat']);
});
test('another plan at the same price makes no lines but is remembered', () => {
  const [first, second] = bill({ changes: [change('2026-04-11', 1500, 2), change('2026-04-21', 1500, 4)] }, 1);
  assert.deepEqual(first.lines.map(line => line.amount), [3000, -1000, 2000]); assert.equal(second.total, 6000);
});
test('days are counted in the period they fall in', () => {
  const [, february] = bill({ anchor: '2026-01-31', items: [{ id: 'seat', unitAmount: 3100, quantity: 1 }], changes: [change('2026-03-10', 6200)] }, 1);
  assert.deepEqual(february.lines.map(line => line.amount), [3100, -2100, 4200]);
});
test('tax is on the subtotal, then credit is used up over the invoices', () => {
  const [first, second, third] = bill({ taxBp: 825, credit: 4000, changes: [change('2026-04-11', 6000)] }, 2);
  assert.deepEqual([first.subtotal, first.tax, first.total, first.creditUsed, first.due], [5000, 413, 5413, 4000, 1413]);
  assert.deepEqual([second.creditUsed, second.due, third.due], [0, 6495, 6495]);
  assert.deepEqual(bill({ credit: 7000 }, 2).map(i => [i.creditUsed, i.due]), [[3000, 0], [3000, 0], [1000, 2000]]);
});
test('the subscription that was passed in is not changed', () => {
  const subscription = { anchor: '2026-04-01', currency: 'USD', items: [{ id: 'seat', unitAmount: 3000, quantity: 1 }], changes: [change('2026-04-21', 9000), change('2026-04-11', 6000)] };
  const copy = structuredClone(subscription); billSubscription(subscription, 2); assert.deepEqual(subscription, copy);
});
