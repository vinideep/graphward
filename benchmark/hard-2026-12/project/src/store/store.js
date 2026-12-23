/** In-memory tables behind an async interface. Rows are copied both ways, and every call yields. */
export function createStore() {
  const tables = new Map();
  const table = name => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  };
  const tick = () => new Promise(resolve => setImmediate(resolve));
  return {
    async get(name, id) {
      await tick();
      const row = table(name).get(id);
      return row === undefined ? undefined : structuredClone(row);
    },
    async put(name, id, row) {
      await tick();
      table(name).set(id, structuredClone(row));
    },
    async remove(name, id) {
      await tick();
      table(name).delete(id);
    },
    async list(name, matches = () => true) {
      await tick();
      return [...table(name).values()].map(row => structuredClone(row)).filter(matches);
    },
  };
}
