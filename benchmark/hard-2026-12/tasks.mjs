// Hard tasks: does a smaller model with GraphWard get as much right as a bigger one without it?
// Prompts are the same in every arm and never mention GraphWard. Every hidden check follows from
// the prompt or from project/docs/RULES.md. `split` was fixed before any model ran: transcripts of
// "tune" tasks may be read to improve GraphWard; those of "held-out" tasks may not.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT = path.join(here, "project");

const PROMPTS = {
  x1_filter: `Extend the filter language in src/search/filter.js, which order search uses. compileFilter(text) still returns a function row => true or false. It should support:

- comparisons with = != < <= > >= against a number (also negative or with decimals), a 'string' (two single quotes inside a string stand for one), true, false or NULL
- IN (a, b, ...), NOT IN (...), BETWEEN a AND b (both ends included), NOT BETWEEN a AND b, IS NULL, IS NOT NULL
- LIKE and NOT LIKE, where % stands for any text and _ for one character; every other character stands for itself and case matters
- NOT, AND, OR and parentheses, binding as in SQL
- dotted field names such as customer.tier; a field or step that the row does not have is NULL

NULL behaves as in SQL: a comparison with it is neither true nor false but unknown, NOT, AND, OR, IN and BETWEEN treat unknown as SQL does, and a row matches only when the whole filter is true. Comparing values of different types (a number with a string) is unknown as well.
Keywords can be written in any case; field names are case-sensitive. Blank text matches every row.
A filter that cannot be read throws a DomainError with code BAD_FILTER and a "position": the index in the text where the unexpected token starts, or the length of the text when it ends too early. An unfinished string is reported at its opening quote.`,

  x2_queue: `Rewrite src/jobs/queue.js so that createQueue({ clock, concurrency = 1, maxAttempts = 3, baseDelayMs = 100, maxDelayMs = 1000 }) works like this:

- add({ id, key, priority = 0, run }) returns a promise for the job's result. run(signal, attempt) gets an AbortSignal and the attempt number, starting at 1.
- At most "concurrency" jobs run at once. Of the jobs that could start, the one with the highest priority starts first; with equal priority, the one that was added first.
- Jobs with the same key run one at a time and strictly in the order they were added, whatever their priority. Jobs without a key are independent.
- A job that fails is tried again, up to maxAttempts attempts in all. The delay after attempt n is baseDelayMs * 2^(n-1), at most maxDelayMs. A job that waits for its next attempt takes no concurrency slot, but it still holds its key. When its time comes it competes for a slot by the rules above. After the last attempt the promise rejects with the last error. An error whose "retryable" is false is not tried again.
- Adding an id whose promise is still open returns that same promise and does not run anything twice. Once the promise has settled, the id can be used again.
- cancel(id) returns whether there was an open job with that id. The job's promise rejects at once with a DomainError with code CANCELLED. A job that is not running never runs again. A running job gets its signal aborted, is not tried again, and keeps its slot and its key until its run has really ended.
- drain() resolves when no job is left: none queued, waiting or still running, including jobs that were added in the meantime.
- size() returns { queued, running, waiting }. A cancelled job that has not ended yet still counts as running.

All waiting goes through the clock that is passed in (see src/lib/clock.js).`,

  x3_proration: `Subscriptions can change in the middle of a billing period. Extend billSubscription in src/billing/invoices.js (and what it uses) as follows.

- The subscription can have interval: 'month' (default) or 'year', and changes: [{ date, itemId, unitAmount, quantity }], in any order. A change gives the item's complete new state. An itemId that is not known yet is a new item.
- Period n starts n intervals after the anchor date. A day that the month does not have becomes the last day of that month, always worked out from the anchor: 31 January is followed by 28 February and then 31 March. The end of a period is not part of it.
- Each period starts with one line per item: { itemId, kind: 'full', from, to, amount }. Changes dated on or before the first day of the period are already part of it.
- A change later in the period that makes the item cost more than it costs now (unitAmount * quantity) takes effect that day. It adds a line of kind 'credit' (negative) for the old cost and one of kind 'charge' for the new cost, both from the change date to the end of the period. The amount is the cost * days left / days in the period, where the day of the change counts as a day left. Halves are rounded away from zero.
- A change that makes the item cost less waits and takes effect at the start of the next period. A later change to the same item replaces a waiting one. Until then the item still costs what it did.
- A change to the same cost takes effect at once and adds no lines.
- When the same item changes more than once on one day, only the last one in the list counts.
- Lines of 0 are left out. Quantity 0 means the item is gone.
- Order of the lines: the full ones first, then by date, the credit before the charge.
- Tax is on the subtotal, as now. The subscription can also have a "credit" in minor units, which is used up by the invoices from the first on. Each invoice gets creditUsed and due (the total minus creditUsed).`,

  x4_partial_refund: `Shops want to refund a part of an order. Extend refundOrder:

- lines: [{ sku, quantity }] says what to refund. Without it, everything that has not been refunded yet is refunded.
- The value of a unit includes its share of the order's discount and of the tax. However an order is refunded, in one go or unit by unit, the customer gets back exactly what they paid, to the cent. Shipping is refunded together with the last unit.
- restock: false keeps the units off the shelf (default true).
- The order's status becomes partially_refunded, and refunded once every unit is back. Refunding an order that is completely refunded is still ALREADY_REFUNDED.
- Asking for more units than are left is REFUND_EXCEEDS_ORDER. An empty list, a product that is not in the order, or a quantity that is not a whole number above zero is BAD_REFUND.

All reports have to be right after a partial refund: revenue by category, tax and customer statements must agree with the ledger. The production log already contains refunds from before this change. Follow the project's rules.`,

  x5_oversell: `We get these complaints when the shop is busy:

1. Two customers got an order confirmation for the same last unit.
2. Some checkouts never finish. It happens when several orders contain the same products, and also when a customer tries again after a payment was declined.
3. After a checkout failed because one product was out of stock, other products in that cart show fewer units than there are.
4. Twice a customer paid, got an error and no order, because the payment took longer than the reservation was valid.

Find the causes and fix them. Customers must not have to wait for somebody else's payment, and reservations that nobody pays for must still expire.`,

  x6_event_version: `Two changes that belong together.

1. Marketing wants to know what each discount code costs. placeOrder accepts discounts: [{ code, amount }] and channel ('web', 'shop' or 'phone', default 'web'). The old discount number keeps working and counts as one discount with the code "manual". Giving both, an amount that is negative or not whole, or more discount than the goods are worth is BAD_DISCOUNT. order.placed events are written as version 3, which has discounts and channel, and no longer has discount. Orders in older events have the channel "unknown", and their discount, if they had one, has the code "manual". Add discountReport(ctx, tenantId, { currency = 'USD', from, to }) to the reports: the amount given away per code, such as { SPRING: 300 }, from the orders placed in that time. Refunds do not change it. Its API route is reports.discounts.

2. customerTotals adds up yen and dollars. Make spent and refunded objects with an amount per currency, such as { USD: 1200, JPY: 500 }. A currency without an amount is left out.

The production log has order.placed events of versions 1 and 2, and the store has customer snapshots saved by the current code. Both must keep working after the deployment without a migration step. Follow the project's rules.`,

  x7_reports: `Our accountant found three things in the reports:

1. For some orders with a discount the amounts per product differ by a cent between the order and the reports. And when such an order is refunded, its lines on the customer statement do not go back to zero: one shows 0.01 and another -0.01. A free gift in a discounted order can even show revenue of -0.01.
2. A refund in March of an order from January is missing from the March reports.
3. After an order with only free samples, revenue by category shows NaN.

Find the causes and fix them where they are, because other code uses the same helpers.`,

  x8_promotions: `Rewrite bestPromotions(cart, promotions) in src/pricing/promotions.js so that it finds the best combination of promotions. The cart is a list of { sku, category, unitAmount, quantity }. The result is { applied, discount, lines }: the ids in the order they were applied, the total discount, and what is left to pay per cart line.

Every promotion has an id and a type:
- buy_x_get_y { sku, buy, free }: in every complete group of buy + free units of that product, "free" units cost nothing
- category_percent { category, basisPoints }: a percentage off what is left on each line of that category, rounded per line
- order_percent { basisPoints }: a percentage off what is left on the whole cart
- order_amount { amount }: an amount off the whole cart
The order types are spread over the lines in proportion to what is left on them.

Any promotion can also have:
- maxDiscount: the most it takes off (spread over its lines in proportion to what it would have taken off)
- minSpend: it can only be used if at least this much is left on the whole cart when its turn comes
- group: at most one promotion of a group can be used
- exclusive: true: it cannot be combined with any other

Promotions are applied by type, in the order listed above, and by id within a type. Each works on what the ones before it left, and nothing goes below zero. A promotion that takes nothing off is not used.
The best combination has the biggest discount. If several have, take the one with the fewest promotions, and then the one whose ids, sorted, come first. 15 promotions must take less than a second.`,
};

const SPLIT = { x1_filter: "tune", x3_proration: "tune", x5_oversell: "tune", x7_reports: "tune", x2_queue: "held-out", x4_partial_refund: "held-out", x6_event_version: "held-out", x8_promotions: "held-out" };
export const KIND = { x1_filter: "logic", x2_queue: "logic", x3_proration: "logic", x8_promotions: "logic", x4_partial_refund: "cross-file", x5_oversell: "cross-file", x6_event_version: "cross-file", x7_reports: "cross-file" };

const testNames = (file) => [...readFileSync(file, "utf8").matchAll(/^test\((['"`])((?:\\.|(?!\1).)*)\1\s*,/gm)].map((match) => match[2].replace(/\\(['"`])/g, "$1"));
export const hiddenChecks = (id) => testNames(path.join(here, "hidden", `${id}.test.js`));

/**
 * One check per hidden test, and one for the project's own tests as they were at the start. A test
 * that never reports (an endless loop, a file that does not load) has failed.
 */
export function gradeDir(id, dir, hidden = path.join(here, "hidden", `${id}.test.js`)) {
  const work = path.join(dir, ".hidden-grade");
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  cpSync(hidden, path.join(work, "hidden.test.js"));
  for (const name of readdirSync(path.join(PROJECT, "test"))) cpSync(path.join(PROJECT, "test", name), path.join(work, name));
  const run = (files) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-timeout=10000", ...files], { cwd: work, encoding: "utf8", timeout: 90_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 }).stdout ?? "";
  const names = testNames(hidden);
  const ok = new Set([...run(["hidden.test.js"]).matchAll(/^\s*ok \d+ - (.*)$/gm)].map((match) => match[1].replaceAll("\\#", "#").trim()));
  const own = readdirSync(work).filter((name) => name.endsWith(".test.js") && name !== "hidden.test.js");
  const visible = run(own);
  const visibleOk = /^# fail 0$/m.test(visible) && /^# cancelled 0$/m.test(visible) && !/^# pass 0$/m.test(visible);
  rmSync(work, { recursive: true, force: true });
  const failed = names.filter((name) => !ok.has(name));
  if (!visibleOk) failed.push("the project's own tests still pass");
  const total = names.length + 1;
  return { pass: failed.length === 0, passed: names.filter((name) => ok.has(name)), failed, score: Number(((total - failed.length) / total).toFixed(3)), detail: failed.length ? `failed ${failed.length}/${total}: ${failed.join(" | ")}` : `all ${total}` };
}

export const TASKS = Object.fromEntries(Object.entries(PROMPTS).map(([id, prompt]) => [id, {
  split: SPLIT[id], kind: KIND[id], prompt,
  setup(dir) { const plant = path.join(here, "plant", id); if (existsSync(plant)) cpSync(plant, dir, { recursive: true }); },
  grade: (dir) => gradeDir(id, dir),
}]));
