import { systemClock } from '../lib/clock.js';
import { DomainError } from '../lib/errors.js';

/** Background jobs with priorities, ordering per key, retries and cancellation. */
export function createQueue({ clock = systemClock, concurrency = 1, maxAttempts = 3, baseDelayMs = 100, maxDelayMs = 1000 } = {}) {
  let sequence = 0;
  const jobs = new Set(); // every job that still holds its place, in the order it was added
  const byId = new Map(); // jobs whose promise is still open
  let drained = [];

  const count = state => [...jobs].filter(job => job.state === state).length;
  const headOfKey = job => job.key === undefined || [...jobs].find(other => other.key === job.key) === job;

  function pump() {
    while (count('running') < concurrency) {
      const next = [...jobs].filter(job => job.state === 'queued' && headOfKey(job)).sort((a, b) => b.priority - a.priority || a.sequence - b.sequence)[0];
      if (!next) break;
      start(next);
    }
    if (!jobs.size) { for (const resolve of drained) resolve(); drained = []; }
  }
  function close(job, settle, value) {
    if (byId.get(job.id) === job) byId.delete(job.id);
    settle(value);
  }
  async function start(job) {
    job.state = 'running';
    job.attempt++;
    job.controller = new AbortController();
    let error, value, failed = false;
    try { value = await job.run(job.controller.signal, job.attempt); } catch (caught) { failed = true; error = caught; }
    if (job.cancelled) jobs.delete(job);
    else if (!failed) { jobs.delete(job); close(job, job.resolve, value); }
    else if (error?.retryable === false || job.attempt >= maxAttempts) { jobs.delete(job); close(job, job.reject, error); }
    else {
      job.state = 'waiting';
      job.timer = clock.setTimeout(() => { job.state = 'queued'; pump(); }, Math.min(maxDelayMs, baseDelayMs * 2 ** (job.attempt - 1)));
    }
    pump();
  }
  return {
    clock,
    add({ id, key, priority = 0, run }) {
      const pending = byId.get(id);
      if (pending) return pending.promise;
      const job = { id, key, priority, run, sequence: sequence++, attempt: 0, state: 'queued' };
      job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
      jobs.add(job);
      byId.set(id, job);
      queueMicrotask(pump);
      return job.promise;
    },
    cancel(id) {
      const job = byId.get(id);
      if (!job) return false;
      if (job.state === 'running') { job.cancelled = true; job.controller.abort(); } else { clock.clearTimeout(job.timer); jobs.delete(job); }
      close(job, job.reject, new DomainError('CANCELLED', `Job ${id} was cancelled`));
      queueMicrotask(pump);
      return true;
    },
    drain: () => (jobs.size ? new Promise(resolve => drained.push(resolve)) : Promise.resolve()),
    size: () => ({ queued: count('queued'), running: count('running'), waiting: count('waiting') }),
  };
}
