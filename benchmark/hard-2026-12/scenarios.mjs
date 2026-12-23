// The same hard tasks as a busy person would ask for them: a short ticket with the names the code
// must use, and none of the detailed rules. A simulated user (../spec-2026-12/simuser.mjs) knows the
// rules and answers only what it is asked. Graded by the same hidden tests as the full prompts.
// Used by ../spec-2026-12/run.mjs with SPEC_SCENARIOS_FILE. Written before any run; GraphWard was
// never tuned on these.
import { gradeDir } from "./tasks.mjs";

const scenario = (id, { prompt, persona, wants, facts }) => ({
  prompt, persona, codeFacts: facts, grade: (dir) => gradeDir(id, dir),
  requirements: wants.map((text, index) => ({ id: `REQ-${index + 1}`, source: "user", text })),
});
const RULES = "The project's rules (money, audit, tenants, idempotency keys, locks, event versions, API) are written in docs/RULES.md.";

export const SCENARIOS = {
  x1_filter: scenario("x1_filter", {
    prompt: "Order search only understands `field = value AND ...`. Our support staff know SQL. Make compileFilter in src/search/filter.js take a proper WHERE-style filter: comparisons, AND/OR/NOT with parentheses, IN, BETWEEN, LIKE, IS NULL and dotted field names. When a filter can't be read, the BAD_FILTER error needs a useful `position`.",
    persona: "You run the support tools of a shop platform and know SQL well.",
    wants: [
      "NULL behaves exactly as in SQL: comparing with NULL is unknown, NOT unknown is unknown, `x NOT IN (1, NULL)` never matches, and a row matches only when the whole filter is true.",
      "A field or a step of a dotted name that the row does not have counts as NULL.",
      "Comparing values of different types, such as a number with a string, is unknown too: neither `=` nor `!=` matches.",
      "LIKE is case-sensitive; only % and _ are special, every other character stands for itself.",
      "Keywords can be in any case; field names are case-sensitive.",
      "Two single quotes inside a string stand for one. Numbers can be negative or have decimals; true and false are values too.",
      "`position` is the index where the unexpected token starts, or the length of the text when it ends too early. An unfinished string is reported at its opening quote.",
      "Blank text matches every row.",
    ],
    facts: ["src/search/search.js calls compileFilter for order search.", "Errors are DomainError with a code (src/lib/errors.js)."],
  }),
  x2_queue: scenario("x2_queue", {
    prompt: "Our background jobs need priorities, order per key, retries and cancelling. Extend src/jobs/queue.js: createQueue({ clock, concurrency = 1, maxAttempts = 3, baseDelayMs = 100, maxDelayMs = 1000 }) with add({ id, key, priority = 0, run(signal, attempt) }), cancel(id), drain() and size() returning { queued, running, waiting }.",
    persona: "You run the background work of a shop platform; jobs with one key belong to one customer.",
    wants: [
      "Jobs with the same key run one at a time and strictly in the order they were added, whatever their priority. Jobs without a key are independent.",
      "A higher number is a higher priority; with equal priority the job added first starts first. A job that is due for a retry competes by the same rules, with its original place.",
      "The delay after attempt n is baseDelayMs * 2^(n-1), at most maxDelayMs. maxAttempts counts all attempts, the first included. Then the promise rejects with the last error.",
      "A job that waits for a retry takes no concurrency slot but still holds its key.",
      "An error whose `retryable` is false is not tried again.",
      "Adding an id whose promise is still open returns that same promise and runs nothing twice. After it has settled the id can be used again.",
      "cancel returns whether there was an open job with that id, and the job's promise rejects at once with a DomainError with code CANCELLED.",
      "Cancelling a running job aborts its signal and it is not tried again, but it keeps its slot and its key, and counts as running, until its run has really ended.",
      "drain resolves when nothing is queued, waiting or running any more, including jobs added in the meantime.",
    ],
    facts: ["src/lib/clock.js has the clock interface with setTimeout, and a fake clock for tests.", "Errors are DomainError with a code (src/lib/errors.js)."],
  }),
  x3_proration: scenario("x3_proration", {
    prompt: "Customers want to change their plan in the middle of a billing period. Let billSubscription take changes: [{ date, itemId, unitAmount, quantity }], an interval of 'month' or 'year', and a credit that the invoices use up (add creditUsed and due to each invoice). A change should show as invoice lines of kind 'credit' and 'charge'.",
    persona: "You are responsible for billing at a company that sells subscriptions.",
    wants: [
      "A period that starts on a day the month does not have starts on that month's last day, always worked out from the anchor: 31 January, 28 February, 31 March.",
      "A change that makes the item dearer takes effect that day: a credit for the old cost and a charge for the new cost, both from the change date to the end of the period.",
      "The amounts are cost * days left / days in the period; the day of the change counts as a day left; halves are rounded away from zero.",
      "A change that makes the item cheaper waits and takes effect at the start of the next period, without lines. A later change to the same item replaces a waiting one; until then the item still costs what it did.",
      "A change that costs the same takes effect at once and adds no lines.",
      "A change on or before the first day of a period is part of that period's full charge.",
      "When one item changes several times on one day, only the last one in the list counts. The changes can be in any order.",
      "A change gives the complete new state of the item. An unknown itemId is a new item; quantity 0 means the item is gone. Lines of 0 are left out.",
      "The full lines come first, then the others by date, the credit before the charge.",
      "Tax stays on the subtotal; the credit is used after tax, from the first invoice on.",
    ],
    facts: ["The invoice lines have itemId, kind, from, to and amount (src/billing/invoices.js).", "Money is whole minor units; percentOf in src/lib/money.js rounds."],
  }),
  x4_partial_refund: scenario("x4_partial_refund", {
    prompt: "Shops want to refund part of an order, not just all of it. Let refundOrder take lines: [{ sku, quantity }] and a restock option.",
    persona: "You run the shop platform and answer to shop owners and their accountants.",
    wants: [
      "Without lines, everything that has not been refunded yet is refunded.",
      "The value of a unit includes its share of the discount and the tax. However the order is refunded, in one go or unit by unit, the customer gets back exactly what they paid, to the cent.",
      "Shipping is refunded together with the last unit.",
      "restock: false keeps the units off the shelf; the default is true.",
      "The order's status becomes partially_refunded, and refunded once every unit is back. Refunding a completely refunded order is still ALREADY_REFUNDED.",
      "Asking for more units than are left is the error REFUND_EXCEEDS_ORDER, also when a product is listed twice.",
      "An empty list, a product that is not in the order, or a quantity that is not a whole number above zero is the error BAD_REFUND.",
      "All reports (revenue by category, tax, customer statements) must agree with the ledger after a partial refund.",
    ],
    facts: [RULES, "The reports are built from the events in the log (src/reports/activity.js), which may hold refunds from before this change.", "The API route orders.refund is in src/api/handlers.js."],
  }),
  x6_event_version: scenario("x6_event_version", {
    prompt: "Marketing wants to know what each discount code costs. Let placeOrder take discounts: [{ code, amount }] and a channel, put both in the order.placed event, and add discountReport(ctx, tenantId, { currency, from, to }) with a route reports.discounts. Also, customerTotals adds up yen and dollars: make spent and refunded amounts per currency, like { USD: 1200, JPY: 500 }.",
    persona: "You are the lead developer; the system has been in production for two years.",
    wants: [
      "The channel is 'web', 'shop' or 'phone'; the default is 'web'.",
      "The old `discount` number keeps working and counts as one discount with the code 'manual'.",
      "Giving both discount and discounts, an amount that is negative or not whole, or more discount than the goods are worth is the error BAD_DISCOUNT.",
      "The event becomes version 3, with discounts and channel and without the old discount field.",
      "Orders in older events get the channel 'unknown'; their discount, if they had one, gets the code 'manual', otherwise the list is empty.",
      "The report is an object with the amount per code, such as { SPRING: 300 }, for orders placed in the time range. Refunds do not change it.",
      "A currency without an amount is left out of spent and refunded.",
      "Everything must keep working after the deployment without a migration step, also with the customer snapshots that the current code has saved.",
    ],
    facts: [RULES, "Old event versions are brought up to date in src/events/upcast.js.", "customerTotals keeps snapshots in the store (src/projections/customers.js)."],
  }),
  x8_promotions: scenario("x8_promotions", {
    prompt: "bestPromotions in src/pricing/promotions.js should find the best combination of promotions instead of the one biggest percentage. Types: buy_x_get_y { sku, buy, free }, category_percent { category, basisPoints }, order_percent { basisPoints }, order_amount { amount }. Each can also have maxDiscount, minSpend, group and exclusive. Keep returning { applied, discount, lines }.",
    persona: "You design the promotions of a shop platform.",
    wants: [
      "Promotions are applied by type in this order: buy_x_get_y, category_percent, order_percent, order_amount, and by id within a type. Each works on what the ones before it left.",
      "buy_x_get_y: in every complete group of buy + free units, `free` units cost nothing.",
      "category_percent is rounded per line. The order types are spread over the lines in proportion to what is left on them.",
      "maxDiscount is the most a promotion takes off, spread over its lines in proportion to what it would have taken off.",
      "minSpend: the promotion can only be used if at least this much is left on the whole cart when its turn comes.",
      "At most one promotion of a group can be used. An exclusive one cannot be combined with any other.",
      "The best combination has the biggest discount; then the fewest promotions; then the one whose ids, sorted, come first.",
      "applied lists the ids in the order they were applied. lines is what is left to pay per cart line. A promotion that takes nothing off is not listed. Nothing goes below zero.",
      "Fifteen promotions must be decided in less than a second.",
    ],
    facts: ["Money is whole minor units; allocate and percentOf in src/lib/money.js split and round.", "The cart lines have sku, category, unitAmount and quantity."],
  }),
};
