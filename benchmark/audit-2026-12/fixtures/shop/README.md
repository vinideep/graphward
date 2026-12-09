# shop

A small order and billing service: users, orders, coupons, refunds, receipts and reports.
Money is stored in cents. Routes take `(user, params)` and return `{ status, body }`.
