// Plausible wrong solutions, as one edit to the reference: [what is wrong, file, from, to].
const F = "src/search/filter.js", Q = "src/jobs/queue.js", I = "src/billing/invoices.js", P = "src/billing/periods.js", R = "src/orders/refunds.js", S = "src/inventory/stock.js", L = "src/lib/locks.js", M = "src/lib/money.js", A = "src/reports/activity.js", X = "src/pricing/promotions.js", U = "src/events/upcast.js", C = "src/projections/customers.js", O = "src/orders/orders.js";
export const MUTANTS = {
  x1_filter: [
    ["NOT turns unknown into true", F, "const not = value => (value === null ? null : !value);", "const not = value => !value;"],
    ["different types are compared, not unknown", F, " || typeof a !== typeof b ? null", " ? null"],
    ["LIKE leaves pattern characters special", F, "char.replace(/[\\\\^$.*+?()[\\]{}|/]/g, '\\\\$&')", "char"],
    ["the end of the text is not a position", F, "{ kind: 'end', position: text.length }", "{ kind: 'end', position: -1 }"],
  ],
  x2_queue: [
    ["a waiting retry frees its key", Q, "other.key === job.key) === job", "other.key === job.key && other.state !== 'waiting') === job"],
    ["cancelling a running job frees its slot at once", Q, "job.cancelled = true; job.controller.abort(); }", "job.cancelled = true; job.controller.abort(); jobs.delete(job); }"],
    ["a retry keeps no place in the order", Q, "job.state = 'queued'; pump();", "job.state = 'queued'; job.sequence = sequence++; pump();"],
    ["the delay has no cap", Q, "Math.min(maxDelayMs, baseDelayMs * 2 ** (job.attempt - 1))", "baseDelayMs * 2 ** (job.attempt - 1)"],
  ],
  x3_proration: [
    ["the day of the month runs over", P, "Math.min(day, lastDay)", "day"],
    ["a waiting downgrade survives a later change", I, "      waiting.delete(itemId);\n", ""],
    ["every change on one day counts", I, "      if (changes.some(later => later.date === date && later.itemId === itemId)) continue;\n", ""],
    ["the credit is rounded towards zero", I, "amount: -share(before, left, days)", "amount: Math.ceil(-(before * left) / days)"],
  ],
  x4_partial_refund: [
    ["each unit is rounded on its own", R, "upTo(amount, before + quantity, line.quantity) - upTo(amount, before, line.quantity)", "Math.round((amount * quantity) / line.quantity)"],
    ["old refunds in the log lose their lines", A, "if (sign < 0 && data.lines) {", "if (sign < 0) {"],
    ["the API drops the new fields", "src/api/handlers.js", "orderId, lines, restock, idempotencyKey })],", "orderId, idempotencyKey })],"],
    ["the request is not part of the key", R, "request: { orderId, lines, restock: restock ? undefined : false }", "request: { orderId }"],
  ],
  x5_oversell: [
    ["locks are taken in the caller's order", L, "[...new Set(keys)].sort()", "[...new Set(keys)]"],
    ["the sweeper takes orders that are being paid", O, "      await startPayment(ctx, tenantId, orderId);\n", ""],
    ["one lock for everything", L, "async withLocks(keys, fn) {", "async withLocks(keys, fn) {\n      keys = ['all'];"],
    ["state is not read again under the lock", S, "if (!from.includes(current.status) || !stillApplies(current)) return false;", "if (!from.includes(known.status)) return false;"],
  ],
  x6_event_version: [
    ["old snapshots are taken as they are", C, "saved?.format === FORMAT ? saved : undefined", "saved"],
    ["snapshots are never used", C, "saved?.format === FORMAT ? saved : undefined", "undefined"],
    ["no discount becomes a manual discount of 0", U, "discount ? [{ code: 'manual', amount: discount }] : []", "[{ code: 'manual', amount: discount }]"],
    ["newer versions are read as they are", U, "if (event.version > current) fail(", "if (event.version > current + 9) fail("],
  ],
  x7_reports: [
    ["a refund outside the range hides the order", A, "    if (event.at < from || event.at >= to) continue;\n    const shared", "    if (event.at < from || event.at >= to) { orders.delete(data.orderId); continue; }\n    const shared"],
    ["negative amounts round the other way", M, "const size = Math.abs(total);", "if (total < 0) { const up = allocate(-total, [...weights].reverse()).reverse(); return up.map(part => -part || 0); }\n  const size = Math.abs(total);"],
    ["leftover cents go to the first parts, free ones too", M, "parts[remainders[i].index]++", "parts[i]++"],
    ["free orders give nothing instead of an even split", M, "if (all === 0) return allocate(total, weights.map(() => 1));", ""],
  ],
  x8_promotions: [
    ["ties go to the first found", X, "  if (a.applied.length !== b.applied.length) return a.applied.length < b.applied.length;\n", ""],
    ["the minimum spend is checked on the full cart", X, "if (sum(state.lines) < (promotion.minSpend ?? 0)) continue;", "if (sum(full) < (promotion.minSpend ?? 0)) continue;"],
    ["the cap is not spread", X, "return sum(each) > cap ? allocate(cap, each) : each;", "return each;"],
    ["exclusive ones can start a combination", X, "promotion.exclusive);", "false);"],
  ],
};
