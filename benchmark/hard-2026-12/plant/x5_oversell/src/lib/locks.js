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
    /** Runs `fn` while holding every key. */
    async withLocks(keys, fn) {
      const releases = [];
      for (const key of keys) releases.push(await acquire(key));
      const result = await fn();
      for (const release of releases) release();
      return result;
    },
  };
}
