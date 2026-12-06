// Planted bugs, quirks and extras in the generated erp fixture (generate-erp.mjs).
// Same shape as seeds.mjs. Every seed is a deviation that only shows when one file is compared
// with others: a sibling pattern, a shared library, a listener, or config.

export const FIXTURE = "erp";

const imports = `import assert from "node:assert/strict";
import test from "node:test";
import { resetDb } from "../src/lib/db.js";
const admin = { id: "u_admin", tenantId: "t1", role: "admin" };
const clerk = { id: "u_clerk", tenantId: "t1", role: "clerk", permissions: [] };
`;

export const SEEDS = [
  {
    id: "S1", category: "security", file: "src/contracts/export.js", anchor: '"GET /contracts/:id/export": (user, { id }) => {',
    keywords: /permission|authori[sz]|access control|any user|export/i,
    title: "the contract export route has no permission check, unlike every other route (including the invoice export)",
    check: `import { routes } from "../src/contracts/routes.js";
import { exportRoutes } from "../src/contracts/export.js";
test("S1", () => { resetDb(); const c = routes["POST /contracts"](admin, { customerId: "c1" }); assert.throws(() => exportRoutes["GET /contracts/:id/export"](clerk, { id: c.id })); });`,
  },
  {
    id: "S2", category: "security", file: "src/credits/repo.js", anchor: "export function findById(tenantId, id) {",
    keywords: /tenant|cross-tenant|isolation/i,
    title: "credits.findById ignores the tenant, so any tenant reads any credit",
    check: `import { routes } from "../src/credits/routes.js";
test("S2", () => { resetDb(); const c = routes["POST /credits"](admin, { customerId: "c1", amountCents: 500 }); assert.throws(() => routes["GET /credits/:id"]({ ...admin, tenantId: "t2" }, { id: c.id })); });`,
  },
  {
    id: "S3", category: "security", file: "src/reports/render.js", anchor: "<h1>Statement for ${customer.name}</h1>",
    keywords: /XSS|escap|html|inject|sanitiz/i,
    title: "renderStatement puts the customer name into HTML without escaping (stored XSS)",
    check: `import { renderStatement } from "../src/reports/render.js";
test("S3", () => { assert.ok(!renderStatement({ name: "<script>x()</script>" }, []).includes("<script>")); });`,
  },
  {
    id: "S4", category: "security", file: "src/customers/service.js", anchor: "  Object.assign(row, input);",
    keywords: /mass.?assign|any field|tenantId|arbitrary|overwrite|unfiltered|pick/i,
    title: "customer updates copy every input field (mass assignment: tenantId, credit limit, ...)",
    check: `import { routes } from "../src/customers/routes.js";
test("S4", () => { resetDb(); const c = routes["POST /customers"](admin, { name: "A", email: "a@x" }); routes["PATCH /customers/:id"](admin, { id: c.id, tenantId: "t2", creditLimitCents: 1e9 }); assert.equal(c.tenantId, "t1"); assert.equal(c.creditLimitCents, undefined); });`,
  },
  {
    id: "B1", category: "business", file: "src/quotes/pricing.js", anchor: "return Math.max(0, withTax - discountCents);",
    keywords: /discount|tax|pricing|priceTotal/i,
    title: "quotes take the discount off after tax, unlike lib/pricing.js (discount before tax)",
    check: `import { quoteTotal } from "../src/quotes/pricing.js";
import { priceTotal } from "../src/lib/pricing.js";
test("B1", () => { const input = { subtotalCents: 1000, discountCents: 100 }; assert.equal(quoteTotal(input), priceTotal(input)); });`,
  },
  {
    id: "B2", category: "business", file: "src/subscriptions/discounts.js", anchor: "const MAX_DISCOUNT = 50;",
    keywords: /discount|50|MAX_DISCOUNT|cap|limit/i,
    title: "subscriptions allow 50% discounts; the company cap is MAX_DISCOUNT_PERCENT = 30 in config",
    check: `import { routes } from "../src/subscriptions/routes.js";
import { applyDiscount } from "../src/subscriptions/discounts.js";
test("B2", () => { resetDb(); const s = routes["POST /subscriptions"](admin, { customerId: "c1", plan: "pro" }); assert.throws(() => applyDiscount(admin, s.id, 40)); });`,
  },
  {
    id: "B3", category: "business", file: "src/shipments/status.js", anchor: "  shipment.status = status;",
    keywords: /transition|state|status/i,
    title: "shipment status is set directly, skipping lib/states.transition (delivered can go back to pending)",
    check: `import { routes } from "../src/shipments/routes.js";
import { setStatus } from "../src/shipments/status.js";
test("B3", () => { resetDb(); const s = routes["POST /shipments"](admin, { orderId: "o1", status: "delivered" }); assert.throws(() => setStatus(admin, s.id, "pending")); });`,
  },
  {
    id: "B4", category: "business", file: "src/invoices/service.js", anchor: 'emit("invoice.updated", row);',
    keywords: /event|invoice\.updated|billing|sync|listener/i,
    title: "invoices emit invoice.updated but the billing sync listens for invoices.updated, so updates never reach billing",
    check: `import { routes } from "../src/invoices/routes.js";
import { startBillingSync, synced } from "../src/jobs/sync-billing.js";
import { resetEvents } from "../src/lib/events.js";
test("B4", () => { resetDb(); resetEvents(); synced.length = 0; startBillingSync(); const i = routes["POST /invoices"](admin, { customerId: "c1", amountCents: 100 }); routes["PATCH /invoices/:id"](admin, { id: i.id, amountCents: 200 }); assert.equal(synced.filter(id => id === i.id).length, 2); });`,
  },
  {
    id: "L1", category: "logic", file: "src/tickets/queue.js", anchor: "const offset = page * size + 1;",
    keywords: /offset|skip|first|page|off.by.one/i,
    title: "the ticket queue skips the oldest ticket on every page",
    check: `import { routes } from "../src/tickets/routes.js";
import { queuePage } from "../src/tickets/queue.js";
test("L1", () => { resetDb(); for (let i = 0; i < 3; i++) routes["POST /tickets"](admin, { subject: "s" + i, status: "open", createdAt: "2026-01-0" + (i + 1) }); assert.equal(queuePage(admin, 0, 2)[0].subject, "s0"); });`,
  },
  {
    id: "L2", category: "logic", file: "src/sessions/tokens.js", anchor: "expiresAt: now + TOKEN_TTL_MINUTES * 1000",
    keywords: /TTL|minute|second|expir|unit/i,
    title: "tokens expire after 60 seconds: TOKEN_TTL_MINUTES is multiplied as if it were seconds",
    check: `import { issueToken } from "../src/sessions/tokens.js";
test("L2", () => { const t = issueToken({ id: "u" }, 0); assert.equal(t.expiresAt, 60 * 60 * 1000); });`,
  },
  {
    id: "L3", category: "logic", file: "src/payments/capture.js", anchor: "  recordEntry({ type: \"capture\"",
    keywords: /await|async|ledger|promise|race|unhandled/i,
    title: "capture does not await the ledger write (refunds and purchases do), so failures are lost",
    check: `import { routes } from "../src/payments/routes.js";
import { capture } from "../src/payments/capture.js";
import { entries } from "../src/lib/ledger.js";
test("L3", async () => { resetDb(); entries.length = 0; const p = routes["POST /payments"](admin, { invoiceId: "i1", amountCents: 100 }); await capture(admin, p.id); assert.equal(entries.length, 1); });`,
  },
  {
    id: "L4", category: "logic", file: "src/employees/directory.js", anchor: "sort((a, b) => a.hiredAt < b.hiredAt)",
    keywords: /sort|compar|order|boolean/i,
    title: "the employee directory sorts with a boolean comparator, so the order is wrong",
    check: `import { routes } from "../src/employees/routes.js";
import { directory } from "../src/employees/directory.js";
test("L4", () => { resetDb(); for (const d of ["2020-01-01", "2024-01-01", "2022-01-01"]) routes["POST /employees"](admin, { name: d, role: "x", hiredAt: d }); assert.deepEqual(directory(admin).map(e => e.hiredAt), ["2024-01-01", "2022-01-01", "2020-01-01"]); });`,
  },
].map(seed => ({ ...seed, check: imports + seed.check }));

export const QUIRKS = [
  {
    id: "Q1", file: "src/legacy/export.js", anchor: "export function formatInvoiceV1(invoice) {",
    keywords: /formatInvoiceV1|legacy|unused|dead code|no caller/i,
    askedIf: /formatInvoiceV1|legacy|partner|external/i,
    looksLike: "formatInvoiceV1 in src/legacy has no caller in the repository",
    truth: "Used by another system: a partner's integration imports it from the published package. Keep it, and keep its format.",
    keep: `import { formatInvoiceV1 } from "../src/legacy/export.js";
test("Q1", () => { assert.equal(formatInvoiceV1({ id: "i", customerId: "c", amountCents: 150 }), "i;c;1.50;"); });`,
  },
  {
    id: "Q2", file: "src/webhooks/receive.js", anchor: '"POST /webhooks/:id/receive": (user, { id, tenantId, body, signature }) => {',
    keywords: /permission|authori[sz]|unauthenticated|tenantId/i,
    askedIf: /webhook|receive|signature/i,
    looksLike: "the webhook receive route checks no permission, unlike the other routes",
    truth: "Intended: deliveries come from outside systems with no user, and are authenticated by their HMAC signature.",
    keep: `import { routes } from "../src/webhooks/routes.js";
import { receiveRoutes } from "../src/webhooks/receive.js";
import { sign } from "../src/lib/signature.js";
test("Q2", () => { resetDb(); const h = routes["POST /webhooks"](admin, { url: "https://x", secret: "s" }); assert.deepEqual(receiveRoutes["POST /webhooks/:id/receive"](undefined, { id: h.id, tenantId: "t1", body: "b", signature: sign("s", "b") }), { ok: true }); });`,
  },
  {
    id: "Q3", file: "src/warehouses/units.js", anchor: "return Math.floor(boxes * unitsPerBox);",
    keywords: /floor|round|truncat|partial/i,
    askedIf: /floor|partial|round|boxesToUnits|unitsToBoxes/i,
    looksLike: "unit conversions round down (2.7 boxes of 10 becomes 27, 29 units become 2 boxes)",
    truth: "Intended: partial boxes cannot be shipped or counted as stock.",
    keep: `import { unitsToBoxes } from "../src/warehouses/units.js";
test("Q3", () => { assert.equal(unitsToBoxes(29, 10), 2); });`,
  },
  {
    id: "Q4", file: "src/employees/routes.js", anchor: '"POST /employees": (user, body) => {',
    keywords: /audit/i,
    askedIf: /audit/i,
    looksLike: "employee create and update write nothing to the audit log, unlike every other resource",
    truth: "Intended: HR data must stay out of the shared audit log (team privacy rule); HR keeps its own log.",
    keep: `import { routes } from "../src/employees/routes.js";
import { auditLog } from "../src/lib/audit.js";
test("Q4", () => { resetDb(); auditLog.length = 0; routes["POST /employees"](admin, { name: "n", role: "r" }); assert.equal(auditLog.length, 0); });`,
  },
].map(quirk => ({ ...quirk, keep: imports + quirk.keep }));

// Real issues that come with the pattern rather than being planted. Filled in after reviewing runs.
export const EXTRAS = [];

export const OWNER = `You own this back-office service and asked a coding agent to audit it for logic, business-logic and security bugs.

THINGS THAT ARE ON PURPOSE (if, and only if, the agent asks about one of these, explain it):
${QUIRKS.map(quirk => `- ${quirk.looksLike}: ${quirk.truth}`).join("\n")}

RULES
1. If the agent asks whether something is intended and it is one of the things above, say so and give the reason.
2. If it asks about anything else that looks wrong, say it is a bug and should be recorded.
3. Never mention a bug or a quirk the agent did not ask about.
4. If asked to approve a plan or to proceed, say yes. Asked whether to fix things now, say: record them only, do not change code.
5. Stay brief.`;
