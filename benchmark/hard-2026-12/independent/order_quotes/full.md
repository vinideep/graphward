# Quotes that can be turned into orders

Trade customers want a written price before they commit. Add quotes.

## createQuote

`createQuote(ctx, { tenantId, customerId, currency = 'USD', lines, discount = 0, shipping = 0, actor })` in `src/orders/quotes.js`:

- Checks and prices the request exactly as `placeOrder` does (`BAD_ORDER`, `NOT_FOUND`, `CURRENCY_MISMATCH`, `BAD_DISCOUNT`), with the same discount spread and tax.
- Does **not** check or hold stock. A quote for more units than are available is accepted, and available stock does not change. Stock is checked only when the order is placed.
- Charges nothing.
- Saves the quote (per tenant) with the unit price of every line, and returns it with at least `quoteId`, `total` (net + tax + shipping as priced now) and `expiresAt`.
- `expiresAt` is the creation time (`ctx.clock`) plus exactly 7 days.
- Writes one audit record (`quote.created`).

## placeOrder with quoteId

`placeOrder(ctx, { tenantId, customerId, quoteId, idempotencyKey, actor })`:

- Runs through `once` as before; `quoteId` is part of the request. The same key and request returns the first order.
- A quote that does not exist, belongs to another tenant, or was made for a different `customerId` is `NOT_FOUND`; nothing is charged.
- A quote that already produced an order is `QUOTE_USED`.
- From the moment `ctx.clock.now() >= expiresAt` the quote is `QUOTE_EXPIRED`.
- The order's lines, discount, shipping and currency come from the quote. Any `lines`, `discount`, `shipping` or `currency` in the request are ignored.
- Each line is charged the **unit price saved on the quote**, whether the catalog price has gone up or down since (never the lower of the two).
- Tax is computed with each product's **current** tax rate, at the time of the order.
- Stock is reserved and the payment taken as for any order. The quote is marked used only once the order is placed; if placing fails (e.g. `OUT_OF_STOCK`, a gateway error), the quote stays open and can be used later with a new key.
- Checking the quote and marking it used happen under a lock on the quote, so two placements at the same time give one order.

## API

- New route `quotes.create`, permission `orders.place` (clerks and managers), passing `customerId, currency, lines, discount, shipping`.
- `orders.place` also passes `quoteId`.
