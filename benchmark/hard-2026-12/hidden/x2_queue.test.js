import assert from 'node:assert/strict';
import test from 'node:test';
import { createQueue } from '../src/jobs/queue.js';
import { fakeClock } from '../src/lib/clock.js';

const flush = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)); };
/** A job that ends when told to; `log` gets its starts. */
function manual(log, id, extra = {}) {
  const runs = [];
  return { id, ...extra, runs, run: (signal, attempt) => { log.push(id); return new Promise((resolve, reject) => runs.push({ signal, attempt, resolve, reject })); } };
}
const make = options => { const clock = fakeClock(); return { clock, queue: createQueue({ clock, ...options }) }; };
const quiet = promise => { promise.catch(() => {}); return promise; };

test('no more than `concurrency` jobs run at once', async () => {
  const { queue } = make({ concurrency: 2 }); const log = [];
  const jobs = ['a', 'b', 'c'].map(id => manual(log, id)); jobs.forEach(job => queue.add(job)); await flush();
  assert.deepEqual(log, ['a', 'b']); assert.deepEqual(queue.size(), { queued: 1, running: 2, waiting: 0 });
  jobs[0].runs[0].resolve(); await flush(); assert.deepEqual(log, ['a', 'b', 'c']);
});
test('a higher priority starts first, then the earlier one', async () => {
  const { queue } = make(); const log = [];
  const first = manual(log, 'first'); queue.add(first); await flush();
  const rest = [['low', 0], ['high1', 5], ['mid', 3], ['high2', 5]].map(([id, priority]) => manual(log, id, { priority })); rest.forEach(job => queue.add(job));
  first.runs[0].resolve(); await flush();
  for (const id of ['high1', 'high2', 'mid', 'low']) { rest.find(job => job.id === id).runs[0]?.resolve(); await flush(); }
  assert.deepEqual(log, ['first', 'high1', 'high2', 'mid', 'low']);
});
test('jobs with one key run in the order added, whatever their priority', async () => {
  const { queue } = make({ concurrency: 3 }); const log = [];
  const a = manual(log, 'a', { key: 'k' }), b = manual(log, 'b', { key: 'k', priority: 1 }), c = manual(log, 'c', { key: 'k', priority: 9 }), other = manual(log, 'other');
  [a, b, c, other].forEach(job => queue.add(job)); await flush();
  assert.deepEqual([...log].sort(), ['a', 'other']);
  a.runs[0].resolve(); await flush(); b.runs[0].resolve(); await flush();
  assert.deepEqual(log.filter(id => id !== 'other'), ['a', 'b', 'c']);
});
test('a failing job is tried again with growing, capped delays', async () => {
  const { queue, clock } = make({ maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 300 }); const times = [];
  const done = queue.add({ id: 'a', run: async (signal, attempt) => { times.push(clock.now()); if (attempt < 5) throw new Error('no'); return 'ok'; } });
  await clock.advance(5000);
  assert.equal(await done, 'ok'); assert.deepEqual(times.map((time, i) => (i ? time - times[i - 1] : 0)), [0, 100, 200, 300, 300]);
});
test('after the last attempt the promise rejects with the last error', async () => {
  const { queue, clock } = make({ maxAttempts: 2 }); let runs = 0;
  const done = quiet(queue.add({ id: 'a', run: async () => { throw new Error(`no ${++runs}`); } }));
  await clock.advance(5000); await assert.rejects(done, /no 2/); assert.equal(runs, 2);
});
test('an error marked as not retryable ends the job', async () => {
  const { queue, clock } = make(); let runs = 0;
  const done = quiet(queue.add({ id: 'a', run: async () => { runs++; throw Object.assign(new Error('bad input'), { retryable: false }); } }));
  await clock.advance(5000); await assert.rejects(done, /bad input/); assert.equal(runs, 1);
});
test('a job waiting for its retry gives up its slot but keeps its key', async () => {
  const { queue, clock } = make({ concurrency: 1 }); const log = [];
  const a = manual(log, 'a', { key: 'k' }), b = manual(log, 'b', { key: 'k' }), c = manual(log, 'c');
  [a, b, c].forEach(job => queue.add(job)); await flush();
  a.runs[0].reject(new Error('no')); await flush();
  assert.deepEqual(log, ['a', 'c']); assert.deepEqual(queue.size(), { queued: 1, running: 1, waiting: 1 });
  c.runs[0].resolve(); await flush(); assert.deepEqual(log, ['a', 'c'], 'b must wait for a');
  await clock.advance(100); assert.deepEqual(log, ['a', 'c', 'a']); a.runs[1].resolve(); await flush(); assert.deepEqual(log, ['a', 'c', 'a', 'b']);
});
test('a due retry competes by priority and by when it was added', async () => {
  const { queue, clock } = make(); const log = [];
  const a = manual(log, 'a'), busy = manual(log, 'busy', { priority: 9 }), late = manual(log, 'late'), high = manual(log, 'high', { priority: 1 });
  queue.add(a); await flush(); queue.add(busy); a.runs[0].reject(new Error('no')); await flush();
  queue.add(late); queue.add(high); await clock.advance(1000);
  assert.deepEqual(log, ['a', 'busy'], 'no slot is free yet');
  busy.runs[0].resolve(); await flush(); high.runs[0].resolve(); await flush(); a.runs[1].resolve(); await flush();
  assert.deepEqual(log, ['a', 'busy', 'high', 'a', 'late']);
});
test('adding a pending id returns its promise and runs once', async () => {
  const { queue } = make(); const log = []; const a = manual(log, 'a'); const twin = manual(log, 'a');
  const first = queue.add(a), second = queue.add(twin); await flush(); a.runs[0].resolve(7);
  assert.equal(await first, 7); assert.equal(await second, 7); await flush(); assert.deepEqual(log, ['a']);
  const again = queue.add(twin); await flush(); twin.runs[0].resolve(8); assert.equal(await again, 8);
});
test('a pending id includes one that waits for its retry', async () => {
  const { queue, clock } = make(); let runs = 0;
  const job = () => ({ id: 'a', run: async () => { if (++runs === 1) throw new Error('no'); return runs; } });
  const first = queue.add(job()); await flush(); const second = queue.add(job()); await clock.advance(1000);
  assert.equal(await first, 2); assert.equal(await second, 2); assert.equal(runs, 2);
});
test('a cancelled job that has not started never runs', async () => {
  const { queue } = make(); const log = []; const a = manual(log, 'a'), b = manual(log, 'b');
  queue.add(a); const done = quiet(queue.add(b)); await flush();
  assert.equal(queue.cancel('b'), true); await assert.rejects(done, { code: 'CANCELLED' });
  a.runs[0].resolve(); await flush(); assert.deepEqual(log, ['a']); assert.equal(queue.cancel('b'), false); assert.equal(queue.cancel('nobody'), false);
});
test('cancelling while waiting for a retry ends the job and frees its key', async () => {
  const { queue, clock } = make(); const log = []; const a = manual(log, 'a', { key: 'k' }), b = manual(log, 'b', { key: 'k' });
  const done = quiet(queue.add(a)); queue.add(b); await flush(); a.runs[0].reject(new Error('no')); await flush();
  assert.equal(queue.cancel('a'), true); await assert.rejects(done, { code: 'CANCELLED' }); await flush();
  assert.deepEqual(log, ['a', 'b']); await clock.advance(5000); assert.deepEqual(log, ['a', 'b']);
});
test('cancelling a running job rejects at once but keeps slot and key until it ends', async () => {
  const { queue, clock } = make({ concurrency: 1 }); const log = []; const a = manual(log, 'a', { key: 'k' }), b = manual(log, 'b', { key: 'k' }), c = manual(log, 'c');
  const done = quiet(queue.add(a)); queue.add(b); queue.add(c); await flush();
  assert.equal(queue.cancel('a'), true); assert.equal(a.runs[0].signal.aborted, true); await assert.rejects(done, { code: 'CANCELLED' }); await flush();
  assert.deepEqual(log, ['a']); assert.equal(queue.size().running, 1); assert.equal(queue.cancel('a'), false);
  a.runs[0].reject(new Error('aborted')); await clock.advance(5000); assert.deepEqual(log, ['a', 'b'], 'the cancelled job is not tried again');
});
test('drain waits for retries, cancelled runs and jobs added meanwhile', async () => {
  const { queue, clock } = make(); const log = []; let drained = false; const late = manual(log, 'late');
  queue.add({ id: 'a', run: async (signal, attempt) => { if (attempt === 1) throw new Error('no'); quiet(queue.add(late)); } });
  queue.drain().then(() => { drained = true; }); await flush(); assert.equal(drained, false);
  await clock.advance(1000); assert.deepEqual(log, ['late']); assert.equal(drained, false);
  queue.cancel('late'); await flush(); assert.equal(drained, false); late.runs[0].resolve(); await flush(); assert.equal(drained, true);
  await queue.drain();
});
test('a job that throws before its first await is a failed attempt', async () => {
  const { queue, clock } = make({ maxAttempts: 2 }); let runs = 0;
  const done = quiet(queue.add({ id: 'a', run: () => { runs++; throw new Error('sync'); } })); await clock.advance(1000);
  await assert.rejects(done, /sync/); assert.equal(runs, 2); assert.deepEqual(queue.size(), { queued: 0, running: 0, waiting: 0 });
});
