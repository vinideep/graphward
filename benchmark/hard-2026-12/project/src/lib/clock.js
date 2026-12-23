export const systemClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: handle => clearTimeout(handle),
};

const settle = async () => { for (let i = 0; i < 25; i++) await new Promise(resolve => setImmediate(resolve)); };

/** A clock that moves only when told to. `advance` runs due timers in order and lets promises settle. */
export function fakeClock(start = Date.UTC(2026, 0, 1)) {
  let now = start;
  let sequence = 0;
  const timers = [];
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const timer = { at: now + ms, sequence: sequence++, fn };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      const index = timers.indexOf(timer);
      if (index >= 0) timers.splice(index, 1);
    },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await settle();
        const next = timers.filter(timer => timer.at <= end).sort((a, b) => a.at - b.at || a.sequence - b.sequence)[0];
        if (!next) break;
        timers.splice(timers.indexOf(next), 1);
        now = Math.max(now, next.at);
        next.fn();
      }
      now = end;
      await settle();
    },
  };
}
