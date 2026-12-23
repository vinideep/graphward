Prorate mid-period quantity changes in `billSubscription`

`billSubscription(subscription, through)` in `src/billing/invoices.js` takes a subscription `{ anchor, currency, taxBp, items: [{ id, unitAmount, quantity }], changes }` and returns invoices for periods 0 to `through`. `changes` is optional, and each change is `{ itemId, quantity, on }`, where `on` is a `YYYY-MM-DD` date (UTC). From `on` onwards, the item's quantity becomes `quantity`.

Validation: if a change names an `itemId` that is not one of the subscription's items, or its `on` date is before the anchor date, the function throws a `DomainError` with code `BAD_CHANGE`.

Ordering: changes take effect in date order, whatever their order in the array. Each change is prorated against the quantity in effect just before its date, which is the item's starting quantity or the quantity set by the previous change to that item.

Full lines: each period is billed in advance. For each item, the invoice of a period has one `full` line, `{ itemId, kind: 'full', from: start, to: end, amount: unitAmount × q }`, where `q` is the quantity in effect on the period's first day. This includes a change dated on that first day. If `q` is 0, the item gets no `full` line on that invoice.

Proration lines: a change dated after a period's first day and before its end is prorated. A change on a period's first day is not prorated: it simply sets that period's `full` line and makes no credit or charge lines. A prorated change makes exactly two lines, never one net line, and this holds for increases and decreases alike:

- `{ itemId, kind: 'credit', from: on, to: end, amount }`, where `amount` is negative and is the old quantity prorated;
- `{ itemId, kind: 'charge', from: on, to: end, amount }`, where `amount` is positive and is the new quantity prorated.

To prorate, compute unitAmount × quantity × daysLeft ÷ daysInPeriod. Here daysLeft is the number of days from the change date (counted) to the period end (not counted), and daysInPeriod is the real length of that billing period in days (28 to 31, never a fixed 30). Each line is rounded on its own to a whole minor unit, with halves going away from zero: a credit of 50.5 becomes −51 and a charge of 151.5 becomes 152.

Placement: the credit and charge lines for a change in period `i` appear on the invoice of period `i + 1`, together with that invoice's `full` lines. They do not appear on period `i`'s own invoice, which was already issued in advance. If `i` is the last period requested, its proration lines are on an invoice that is not returned.

Totals: as today, `subtotal` is the sum of all line amounts on the invoice, credits included, `tax` is `percentOf(subtotal, taxBp)`, and `total` is `subtotal + tax`. A subscription without changes is billed exactly as before.
