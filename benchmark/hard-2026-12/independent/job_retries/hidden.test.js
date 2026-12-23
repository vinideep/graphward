import assert from 'node:assert/strict';
import test from 'node:test';
import { createQueue } from '../src/jobs/queue.js';
import { fakeClock } from '../src/lib/clock.js';
import { DomainError } from '../src/lib/errors.js';

/** A run that fails its first `failures` attempts and then returns 'ok'. It logs `${label}${attempt}`. */
const flaky = (failures, seen, label = 'a') => async ({ attempt } = {}) => {
  seen.push(`${label}${attempt}`);
  if (attempt <= failures) throw new Error(`fail ${attempt}`);
  return 'ok';
};
const sleep = (clock, ms) => new Promise(resolve => clock.setTimeout(resolve, ms));
/** Keeps the outcome of a promise without letting a rejection go unhandled. */
const watch = promise => {
  const outcome = { settled: false };
  promise.then(value => Object.assign(outcome, { settled: true, value }), error => Object.assign(outcome, { settled: true, error }));
  return outcome;
};

test('a failed job is tried again and resolves with the later result', async () => {
  const clock = fakeClock();
  const queue = createQueue({ clock });
  const outcome = watch(queue.add({ id: 'a', retries: 3, backoffMs: 1000, run: flaky(1, []) }));
  await clock.advance(10_000);
  assert.equal(outcome.value, 'ok');
});

test('retries counts the tries after the first one', async () => {
  const clock = fakeClock();
  const queue = createQueue({ clock });
  const seen = [];
  watch(queue.add({ id: 'a', retries: 2, backoffMs: 10, run: flaky(99, seen) }));
  await clock.advance(10_000);
  assert.equal(seen.length, 3);
});

test('run is told which attempt it is, counting from one', async () => {
  const clock = fakeClock();
  const queue = createQueue({ clock });
  const seen = [];
  watch(queue.add({ id: 'a', retries: 5, backoffMs: 10, run: flaky(2, seen) }));
  await clock.advance(10_000);
  assert.deepEqual(seen, ['a1', 'a2', 'a3']);
});

test('the first retry waits backoffMs', async () => {
  const clock = fakeClock();
  const queue = createQueue({ clock });
  const seen = [];
  watch(queue.add({ id: 'a', retries: 3, backoffMs: 1000, run: flaky(1, seen) }));
  await clock.advance(999);
  assert.deepEqual(seen, ['a1']);
  await clock.advance(1);
  assert.deepEqual(seen, ['a1', 'a2']);
});

test('each further retry waits twice as long as the one before', async () => {
  const clock = fakeClock();
  const queue = createQueue({ clock });
  const seen = [];
  watch(queue.add({ id: 'a', retries: 3, backoffMs: 1000, run: flaky(3, seen) }));
  await clock.advance(1000);
  assert.deepEqual(seen, ['a1', 'a2']);
  await clock.advance(1999);
  assert.deepEqual(seen, ['a1', 'a2']);
  await clock.advance(1);
  assert.deepEqual(seen, ['a1', 'a2', 'a3']);
});

test('the wait starts when the failed attempt ends', async () => {
  const clock = fakeClock();
  const queue = createQueue({ clock });
  const starts = [];
  const run = async ({ attempt }) => {
    starts.push(clock.now() - Date.UTC(2026, 0, 1));
    if (attempt === 1) { await sleep(clock, 500); throw new Error('slow failure'); }
    return 'ok';
  };
  watch(queue.add({ id: 'a', retries: 3, backoffMs: 1000, run }));
  await clock.advance(10_000);
  assert.deepEqual(starts, [0, 1500]);
});

test('a job that throws a DomainError is not tried again', async () => {
  const clock = fakeClock();
  const queue = createQueue({ clock });
  let calls = 0;
  const outcome = watch(queue.add({ id: 'a', retries: 3, backoffMs: 10, run: async () => { calls++; throw new DomainError('OUT_OF_STOCK'); } }));
  await clock.advance(10_000);
  assert.equal(calls, 1);
  assert.equal(outcome.error?.code, 'OUT_OF_STOCK');
});

test('when every try fails the promise rejects with the error of the last one', async () => {
  const clock = fakeClock();
  const queue = createQueue({ clock });
  const thrown = [];
  const run = async () => { const error = new Error(`fail ${thrown.length + 1}`); thrown.push(error); throw error; };
  const outcome = watch(queue.add({ id: 'a', retries: 3, backoffMs: 10, run }));
  await clock.advance(10_000);
  assert.ok(thrown.length > 1);
  assert.equal(outcome.error, thrown.at(-1));
});

test('other jobs run while a job waits for its retry', async () => {
  const clock = fakeClock();
  const queue = createQueue({ clock });
  const seen = [];
  watch(queue.add({ id: 'a', retries: 3, backoffMs: 1000, run: flaky(1, seen, 'a') }));
  watch(queue.add({ id: 'b', run: flaky(0, seen, 'b') }));
  await clock.advance(500);
  assert.deepEqual(seen, ['a1', 'b1']);
});

test('a job whose wait is over goes behind the jobs already in line', async () => {
  const clock = fakeClock();
  const queue = createQueue({ clock });
  const seen = [];
  watch(queue.add({ id: 'a', retries: 3, backoffMs: 1000, run: flaky(1, seen, 'a') }));
  watch(queue.add({ id: 'b', run: async () => { seen.push('b'); await sleep(clock, 5000); } }));
  watch(queue.add({ id: 'c', run: flaky(0, seen, 'c') }));
  await clock.advance(10_000);
  assert.deepEqual(seen, ['a1', 'b', 'c1', 'a2']);
});

test('size counts a job waiting for its retry as waiting', async () => {
  const clock = fakeClock();
  const queue = createQueue({ clock });
  watch(queue.add({ id: 'a', retries: 3, backoffMs: 1000, run: flaky(1, []) }));
  await clock.advance(10);
  assert.deepEqual(queue.size(), { queued: 0, running: 0, waiting: 1 });
});

test('size counts the job being run apart from the queued ones', async () => {
  const clock = fakeClock();
  const queue = createQueue({ clock });
  watch(queue.add({ id: 'a', run: () => sleep(clock, 1000) }));
  watch(queue.add({ id: 'b', run: async () => {} }));
  await clock.advance(10);
  assert.deepEqual(queue.size(), { queued: 1, running: 1, waiting: 0 });
});

test('adding an id that is still in the queue does not run it twice', async () => {
  const clock = fakeClock();
  const queue = createQueue({ clock });
  let second = 0;
  const first = watch(queue.add({ id: 'a', retries: 3, backoffMs: 1000, run: flaky(1, []) }));
  await clock.advance(10);
  const again = watch(queue.add({ id: 'a', run: async () => { second++; return 'second'; } }));
  await clock.advance(10_000);
  assert.equal(second, 0);
  assert.equal(first.value, 'ok');
  assert.equal(again.value, 'ok');
});

test('an id can be added again once its job has finished', async () => {
  const clock = fakeClock();
  const queue = createQueue({ clock });
  const outcome = watch(queue.add({ id: 'a', run: async () => 'first' }));
  await clock.advance(10);
  assert.equal(outcome.value, 'first');
  const later = watch(queue.add({ id: 'a', run: async () => 'second' }));
  await clock.advance(10);
  assert.equal(later.value, 'second');
});

test('drain waits for a job that is waiting to be retried', async () => {
  const clock = fakeClock();
  const queue = createQueue({ clock });
  watch(queue.add({ id: 'a', retries: 3, backoffMs: 1000, run: flaky(1, []) }));
  const drained = watch(queue.drain());
  await clock.advance(500);
  assert.equal(drained.settled, false);
  await clock.advance(500);
  assert.equal(drained.settled, true);
});
