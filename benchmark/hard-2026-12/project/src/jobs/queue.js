import { systemClock } from '../lib/clock.js';

/** Runs background jobs one after another, in the order they were added. */
export function createQueue({ clock = systemClock } = {}) {
  let tail = Promise.resolve();
  let queued = 0;
  return {
    clock,
    /** `job` is `{ id, run }`. The promise settles as the job does. */
    add(job) {
      queued++;
      const done = tail.then(() => job.run());
      tail = done.catch(() => {}).then(() => { queued--; });
      return done;
    },
    drain: () => tail,
    size: () => ({ queued, running: 0, waiting: 0 }),
  };
}
