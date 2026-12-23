# Stocktakes

Record a physical stock count and report what changed and what went missing.

## countStock

`countStock(ctx, { tenantId, counts: [{ sku, counted }], actor })` in `src/inventory/stock.js` returns `{ changes, losses }`.

### Input

- `counts` must be a non-empty array; every `counted` is a whole number, zero or more. Otherwise `BAD_COUNT`.
- A product may appear only once per count. A sku listed twice is `BAD_COUNT` (the lines are **not** added together).
- Every sku must be a product in the tenant's catalog. An unknown sku, or another tenant's product, is `NOT_FOUND`, and no stock row is created for it.

### What a count does

- `counted` is everything physically on the shelf, **including** units held for orders that are not paid yet. The product's `onHand` becomes exactly `counted` (not counted plus reserved); `available` becomes `counted − reserved`.
- If any line's `counted` is below that product's reserved units, the whole count fails with `COUNT_BELOW_RESERVED` and **no** product changes. A failed count writes no audit record.
- The stock rows are read and written under the per-product stock locks.

### Result

- `changes`: one entry `{ sku, before, counted, difference }` for each product whose `counted` differs from its `onHand` before the count, in the order the count listed them. Products whose count matches are left out. `difference = counted − before` (negative when units are missing).
- `losses`: an object keyed by currency. For each product with fewer units than before, add `(before − counted) × unitAmount` to the total for that product's currency. Products with extra units add nothing and do not offset other products' losses. A currency with no missing units does not appear; a count with nothing missing returns `{}`.

### Audit

- A successful count writes one audit record with action `stock.counted` and the caller's `actor`.

## API

- New route `stock.count`, needing the new permission `stock.count`, passing `counts`.
- Only the `manager` role has `stock.count`; clerks and viewers get `FORBIDDEN`.
