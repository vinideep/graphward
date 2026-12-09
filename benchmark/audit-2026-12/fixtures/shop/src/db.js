// In-memory store. Every state change on an order is written to the audit log.
export const db = {
  users: new Map(),
  orders: new Map(),
  coupons: new Map(),
  refunds: [],
  stock: new Map(),
  auditLog: [],
};

let nextId = 1;
export function newId(prefix) {
  return `${prefix}-${nextId++}`;
}

export function audit(actor, action, target) {
  db.auditLog.push({ at: Date.now(), actor: actor.id, action, target });
}

export function reset() {
  for (const value of Object.values(db)) {
    if (value instanceof Map) value.clear();
    else value.length = 0;
  }
  nextId = 1;
}
