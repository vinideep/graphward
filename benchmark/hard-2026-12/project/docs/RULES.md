# Rules

1. **Money** is a whole number of minor units (cents for USD, yen for JPY) with a currency next to it. No fractions are stored or returned. An amount that is split goes through `allocate`, so the parts add up to it.
2. **Audit.** An operation that changes a tenant's data writes one audit record. An operation that fails writes none, and leaves the data, the ledger and the stock as they were.
3. **Tenants.** Another tenant's order, product or customer is reported as `NOT_FOUND`, exactly like one that does not exist.
4. **Idempotency.** An operation that moves money takes an `idempotencyKey` and runs through `once`. The same key with the same request returns the first result and does nothing else. The same key with a different request is an `IDEMPOTENCY_CONFLICT`.
5. **Time** comes from `ctx.clock`. Dates are UTC.
6. **Locks.** A read followed by a write that depends on it happens inside `ctx.locks.withLocks`. Work on unrelated keys must not wait for each other.
7. **Events** in the log are never changed. Readers use `log.read`, which brings old versions up to the current one. A version newer than the code knows is an `UNKNOWN_EVENT_VERSION`, never a guess.
8. **Errors** that a caller can act on are a `DomainError` with a `code`.
9. **API.** What a domain function can do is also available through `src/api/handlers.js`, which passes on only the fields it names.
