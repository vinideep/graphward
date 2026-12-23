# Top customers

Add `topCustomers(ctx, tenantId, { limit, currency, from, to })` to `src/reports/reports.js` and the route `reports.topCustomers` in `src/api/handlers.js`. It returns an array of `{ customerId, spent, orders }`.

- Built from `activity` rows for the range and currency (currency defaults to USD; `from` inclusive, `to` exclusive; each sale or refund counts by its own time).
- `spent` is what the customer paid in the end: net + tax of all of the customer's rows (sales, shipping, minus refunds), like the customer statement.
- Sorted by `spent` descending; ties by `customerId` ascending (plain string comparison).
- Customers whose `spent` is zero or less are left out altogether (the list can be shorter than the limit).
- `orders` counts the customer's orders whose rows in the range add up to more than zero. An order refunded in the range does not count; a refund of an older order does not count.
- `limit` defaults to 10 when undefined. It must be a positive whole number; 0, negatives, fractions, text like '3', NaN and null fail with `BAD_LIMIT` (a DomainError), even with no data.
- The route passes `limit`, `currency`, `from`, `to` and needs `reports.read` (a clerk gets FORBIDDEN).
