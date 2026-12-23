import { systemClock } from '../lib/clock.js';
import { DomainError } from '../lib/errors.js';

/**
 * Runs background jobs one after another, in the order they are ready. A job is
 * `{ id, run, retries = 0, backoffMs = 0 }`; `run` gets `{ attempt }`, counted from 1.
 * A failed attempt is tried again after a wait, while the jobs behind it carry on.
 */
export function createQueue({ clock = systemClock } = {}) {
  const line = [];
  const pending = new Map();
  let running = null;
  let waiting = 0;
  let idle = null;

  const isIdle = () => !running && !line.length && !waiting;
  const runningCount = () => (running && !waiting ? 1 : 0);

  function settle(entry, outcome) {
    pending.delete(entry.job.id);
    outcome();
  }

  function pump() {
    if (running) return;
    if (!line.length) {
      if (isIdle() && idle) { idle.resolve(); idle = null; }
      return;
    }
    const entry = line.shift();
    running = entry;
    const attempt = ++entry.attempts;
    Promise.resolve()
      .then(() => entry.job.run({ attempt }))
      .then(
        value => { running = null; settle(entry, () => entry.resolve(value)); },
        error => {
          running = null;
          if (attempt <= (entry.job.retries ?? 0) && !(error instanceof DomainError)) {
            waiting++;
            running = entry;
            clock.setTimeout(() => {
              waiting--;
              running = null;
              line.unshift(entry);
              pump();
            }, (entry.job.backoffMs ?? 0) * 2 ** (attempt - 1));
          } else {
            settle(entry, () => entry.reject(error));
          }
        })
      .then(pump);
  }

  return {
    clock,
    /** The promise settles as the job does. A job whose id is still in the queue is not added twice. */
    add(job) {
      if (pending.has(job.id)) return pending.get(job.id);
      const entry = { job, attempts: 0 };
      const done = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
      pending.set(job.id, done);
      line.push(entry);
      pump();
      return done;
    },
    /** Resolves once nothing is queued, running or waiting to be tried again. */
    drain() {
      if (isIdle()) return Promise.resolve();
      if (!idle) {
        let resolve;
        const promise = new Promise(r => { resolve = r; });
        idle = { promise, resolve };
      }
      return idle.promise;
    },
    size: () => ({ queued: line.length, running: runningCount(), waiting }),
  };
}
