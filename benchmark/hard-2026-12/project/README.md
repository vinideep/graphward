# Tillwork

Order, stock and billing backend for small shops. Several shops (tenants) share one installation.

- `src/app.js` wires the parts together; every domain function takes that `ctx` first.
- `src/orders` places and refunds orders, `src/inventory` holds stock, `src/ledger` keeps the books.
- `src/events` is the append-only log that `src/reports` and `src/projections` read.
- `src/billing` bills subscriptions, `src/jobs` runs background work, `src/search` filters rows.

Run the tests with `npm test`. There is no build step and there are no dependencies.
Read [docs/RULES.md](docs/RULES.md) before you change code.
