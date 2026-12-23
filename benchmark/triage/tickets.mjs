#!/usr/bin/env node
// Short tickets in many wordings: does triage see that a wide change comes without its rules?
// `open`: names several new inputs or abilities and few rules, so GraphWard should ask (spec lane).
// `ready`: small, already spelled out, a defect or a question, so it should not.
// Written in one go before the rule was widened. Even entries are for tuning, odd ones held out:
//   node benchmark/triage/tickets.mjs            misses of the tuning half, totals of both
//   node benchmark/triage/tickets.mjs --all      misses of both halves
import { pathToFileURL } from "node:url";

export const OPEN = [
  "searchProducts is too basic. It needs facets, typo tolerance, synonyms and boosting per field.",
  "Rate limiting should be per customer: createLimiter({ windowMs = 1000, max = 10, burst = 5, key }) with take(key), reset(key) and stats().",
  "We're moving to seat-based pricing. calculatePrice has to take { seats, plan, addOns, coupon } and return the total with a breakdown.",
  "Turn src/cache/memory.js into a real cache: get, set with a ttl, delete, namespaces, a maximum size and events.",
  "The importer only reads CSV. Teach parseImport about JSON, XML and Excel files, with column mapping and a preview.",
  "Give exportReport(options) support for filters, grouping, sorting and scheduled runs.",
  "Warehouse staff want to reserve stock. Add reserve({ sku, quantity, orderId, expiresAt }), release(id) and extend(id, minutes) to src/stock/service.ts.",
  "Our webhooks get lost. deliverWebhook should retry, sign the payload, keep a log and pause endpoints that are down.",
  "notifyUser only sends email. It has to support SMS, push and Slack, with preferences per user and quiet hours.",
  "Managers need approvals on expenses. submitExpense should take { amount, category, receipts, approvers } and there must be approve, reject and delegate.",
  "Replace the simple counter in src/metrics/counter.py with counters, gauges and histograms that have labels.",
  "I'd like mergeContacts(primary, duplicates, { strategy, keepHistory, dryRun }) so support can clean up duplicate customers.",
  "The scheduler should understand cron expressions, time zones, holidays and one-off runs. Entry point is `schedule_job`.",
  "Implement session handling in src/auth/session.go: Create, Refresh, Revoke, RevokeAll and List, with device names and idle expiry.",
  "assignTickets hands everything to the first agent. Make it consider skills, workload, shifts and priority instead.",
  "Let customers split a payment: payInvoice(id, { parts: [{ method, amount }], currency }).",
  "`diffDocuments` gives a yes or no today. We want a list of changes: added, removed, moved and edited blocks, with the author.",
  "Loyalty points: earnPoints, redeemPoints, expirePoints and transferPoints in src/loyalty/points.ts, with tiers.",
  "createBooking must handle recurring bookings { every, interval, until, exceptions } and shared rooms.",
  "Bring undo and redo to the editor store. It should cover text, formatting, comments and moved blocks, grouped sensibly.",
  "The quota check in checkQuota is per account. Change it to work per project, per user and per API key, with soft and hard limits.",
  "Please extend the audit trail (src/audit/trail.js) with search, retention, export and redaction.",
  "resolveConfig should merge defaults, the project file, environment variables and flags, and be able to tell where a value came from.",
  "Shipping quotes: quoteShipping({ parcels, from, to, services, insurance }) needs to compare carriers and pick one.",
];

export const READY = [
  "Add a `limit` parameter to listUsers, default 50.",
  "parseDate should return null instead of throwing when the text is empty.",
  "formatMoney shows -0.00 for tiny negative amounts, it should show 0.00.",
  "Rename getUser to findUser everywhere and update the imports, tests and docs.",
  "getProfile should return { id, name, email } instead of only the id.",
  "Remove the unused lodash, moment and request dependencies from package.json.",
  "loadConfig crashes with a TypeError when the options are { cache: true, ttl: 0, dir: null }.",
  "How does createLimiter handle burst, windowMs and max together?",
  "Fix slugify: accents, spaces and capital letters are not converted.",
  "In src/api/users.ts, make listUsers sort by name when no sort is given.",
  "Update the retry delay in src/http/client.ts from 100 to 250.",
  "Which files, tests and docs would change if I rename `Order` to `Purchase`?",
  "Move the date helpers formatDay, parseDay and addDays from src/utils.ts to src/dates.ts.",
  "The total in calculateCart ignores the discount when quantity, price and discount are all strings.",
  "Add `--quiet` to the build command; it hides everything except errors.",
  "toCsv must quote a value when it contains a comma, a quote or a line break.",
  "Bump typescript, eslint and prettier to their latest versions.",
  "sendMail throws ECONNRESET with { host, port, secure, auth } set. It worked in 2.3.",
  "Change the default page size from 20 to 50 in src/config/paging.ts, src/api/list.ts and the README.",
  "Extend `truncate(text, max)` with a third argument `suffix`, default '…'. The result, suffix included, must never be longer than max.",
  "Let `sum` ignore null values.",
  "Write tests for parseDuration that cover days, hours, minutes and invalid input.",
  "Explain what reserve, release and extend do in src/stock/service.ts.",
  "validateEmail accepts addresses with spaces, two @ signs or no domain. Reject those.",
];

// Second set, written on 2026-12-23 after GraphWard took a ticket that opens with a complaint for a bug
// report, and before that was fixed. Both lists complain; only the first asks for something new.
export const COMPLAINT_OPEN = [
  "Exports keep timing out for our bigger customers. Let exportClaims take `pageSize` and `resumeFrom`, and return a `nextToken` so the client can carry on where it stopped.",
  "support is drowning in duplicate tickets because the form just resubmits when the network drops. give createTicket in src/tickets.js a `clientKey` and a `dedupeWindow`, and have it return `created` or `existing`.",
  "Emails go missing when the provider has a bad day and nobody notices. We need sendMail to accept `fallbackProvider`, `maxAttempts` and `onGiveUp`, and a mailStatus(id) in src/mail/status.js.",
  "search is useless once you have a few thousand notes, everything comes back in random order. in src/search.js let searchNotes take `boost`, `recency` and `pinned`.",
  "Our webhooks get dropped if the receiver is down. In src/webhooks/send.js make deliver support `retryPolicy` and `deadLetter`, and add a `webhooks.replay` route.",
  "Two people editing the same page wipe out each other's changes. updatePage should take a `baseVersion` and a `strategy`, and throw PAGE_CONFLICT with `mine` and `theirs`.",
  "One bad row kills the whole nightly import. importRows should accept `onBadRow` and `maxBad` and give back `imported`, `skipped` and `errors`.",
  "Nobody can tell why a payment failed. Have chargeCard in src/pay.ts return `status`, `reason` and `retryable`, and let refundCard take the same `reason`.",
  "The dashboard hangs while the big reports load, so buildReport needs `onProgress`, `signal` and `chunkSize`.",
  "Customers lose their basket when they switch from phone to laptop. Add mergeBaskets to src/basket.js, taking `guestId`, `customerId` and `onConflict`, and a `basket.merged` event.",
  "We got billed twice by the SMS provider last month because there's no cap. let sendSms take `dailyLimit` and `onLimit` and make smsUsage() report `sent`, `failed` and `cost`.",
  "Uploads just stop halfway on bad wifi. uploadFile in src/upload.ts has to accept `partSize`, `parallel` and `resumeId`.",
];
export const COMPLAINT_BUG = [
  "createQueue drops a job when two are added in the same tick. add() returns a promise that never settles; it should run both.",
  "`size()` reports `queued` and `running` swapped after the first job finishes. Look at src/jobs/queue.js.",
  "The retry helper waits `backoffMs` twice: once before the call and once after it. It should only wait between attempts.",
  "exportClaims ignores `from` and `to` when both are the same day, so a one-day export comes out empty.",
  "sendMail fails with `undefined` as the subject if `template` and `locale` are both missing. It should fall back to `en`.",
  "The webhook sender logs `status` and `attempt` in the wrong order in src/webhooks/send.js.",
  "searchNotes returns pinned notes twice when `pinned` and `recent` both match. Each note should come back once.",
  "updatePage doesn't keep `tags` and `author` when only the title is changed.",
  "importRows accepts `delimiter` and `quote` but silently uses a comma anyway. It should use what it is given.",
  "uploadFile stops after the first part when `parallel` and `partSize` are both set; it needs to send all of them.",
  "chargeCard returns `status` and `reason` as undefined for declined cards, they should be set like for the other failures.",
  "mergeBaskets loses the quantity, price and note of an item that is in both baskets. Please fix it in src/basket.js.",
];

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { triageRequest } = await import("../../dist/aidlc/triage.js");
  const options = { gateOff: true, autoApproveAll: true, autoApproveConcrete: true };
  const all = process.argv.includes("--all");
  for (const [name, list, right] of [["open", OPEN, (lane) => lane === "spec" || lane === "clarify"], ["ready", READY, (lane) => lane !== "spec" && lane !== "clarify"],
    ["complaint, new", COMPLAINT_OPEN, (lane) => lane === "spec" || lane === "clarify"], ["complaint, bug", COMPLAINT_BUG, (lane) => lane !== "spec" && lane !== "clarify"]]) {
    const results = list.map((prompt, index) => { const triage = triageRequest(prompt, [], options); return { prompt, triage, ok: right(triage.lane), heldOut: index % 2 === 1 }; });
    const total = (part) => `${part.filter((item) => item.ok).length}/${part.length}`;
    console.log(`${name.padEnd(15)} tuning ${total(results.filter((item) => !item.heldOut))}  held-out ${total(results.filter((item) => item.heldOut))}`);
    for (const item of results) if (!item.ok && (all || !item.heldOut)) console.log(`   ${item.heldOut ? "held-out" : "tuning"} → ${item.triage.lane} ${item.triage.kind ?? ""}: ${item.prompt.slice(0, 110)}`);
  }
}
