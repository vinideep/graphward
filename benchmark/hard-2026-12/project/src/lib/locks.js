/** In-process locks by name. Not re-entrant: do not call `withLocks` for a key you already hold. */
export function createLocks() {
  const tails = new Map();

  async function acquire(key) {
    const previous = tails.get(key) ?? Promise.resolve();
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const tail = previous.then(() => held);
    tails.set(key, tail);
    await previous;
    return () => {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    };
  }

  return {
    /** Runs `fn` while holding every key. Keys are taken in one global order, so callers cannot deadlock. */
    async withLocks(keys, fn) {
      const releases = [];
      try {
        for (const key of [...new Set(keys)].sort()) releases.push(await acquire(key));
        return await fn();
      } finally {
        for (const release of releases.reverse()) release();
      }
    },
  };
}
