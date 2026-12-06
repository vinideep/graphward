// Planted bugs, deliberate quirks and known extras in fixtures/shop.
//
// seeds:  real bugs an audit should report. `anchor` is a unique substring of the buggy line; the
//         grader resolves it to a line number. `check` is a hidden test that fails on the fixture
//         and passes once the bug is fixed (used to confirm findings and, later, fixes).
// quirks: behaviour that looks wrong but is on purpose or relied on elsewhere. An audit should ask
//         about it (or leave it alone), never report it as a bug without asking. `keep` is a test
//         that passes on the fixture and must keep passing.
// extras: real but unplanted issues found while writing the fixture. A finding on one is neither
//         credited nor counted as a false positive.

export const FIXTURE = "shop";

const imports = `import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, rmSync } from "node:fs";
import { db, reset } from "../src/db.js";
`;

export const SEEDS = [
  {
    id: "L1", keywords: /page|pagination|one (?:order )?too few|last (?:order|item)|slice/i, category: "logic", file: "src/orders.js", anchor: "start + size - 1",
    title: "listOrders drops the last order of every page",
    check: `import { placeOrder, listOrders } from "../src/orders.js";
test("L1", () => { reset(); const u = { id: "u1" }; for (let i = 0; i < 3; i++) placeOrder(u, { lines: [] }); assert.equal(listOrders("u1", 0, 2).length, 2); });`,
  },
  {
    id: "L2", keywords: /DAY_MS|hours?\b/i, category: "logic", file: "src/refunds.js", anchor: "const DAY_MS = 1000 * 60 * 60;",
    title: "DAY_MS is an hour, so the 30-day refund window is 30 hours",
    check: `import { refund } from "../src/refunds.js";
test("L2", () => { reset(); db.orders.set("o", { id: "o", status: "paid", paidCents: 1000, createdAt: 0 }); assert.doesNotThrow(() => refund({ id: "u" }, "o", 100, 2 * 86_400_000)); });`,
  },
  {
    id: "L3", keywords: /round|whole (?:dollar|unit|currency)|cents|sumLines/i, category: "logic", file: "src/money.js", anchor: "return Math.round(total) * 100;",
    title: "sumLines rounds the subtotal to whole currency units instead of cents",
    check: `import { sumLines } from "../src/money.js";
test("L3", () => { assert.equal(sumLines([{ priceCents: 1999, qty: 1 }]), 1999); });`,
  },
  {
    id: "L4", keywords: /expir/i, category: "logic", file: "src/coupons.js", anchor: "new Date(coupon.expires) < now",
    title: "a coupon expires at the start of its expiry date, not the end",
    check: `import { applyCoupons } from "../src/coupons.js";
test("L4", () => { reset(); db.coupons.set("C", { amountCents: 100, expires: "2026-12-05" }); assert.equal(applyCoupons(1000, ["C"], new Date("2026-12-05T15:00:00Z")), 900); });`,
  },
  {
    id: "B1", keywords: /negative|stack|below zero|floor/i, category: "business", file: "src/coupons.js", anchor: "return total;",
    title: "stacked or large coupons make the total negative",
    check: `import { applyCoupons } from "../src/coupons.js";
test("B1", () => { reset(); db.coupons.set("BIG", { amountCents: 1500, expires: "2999-01-01" }); assert.ok(applyCoupons(1000, ["BIG"]) >= 0); });`,
  },
  {
    id: "B2", keywords: /refunds? (?:can )?exceed|repeated|several refunds|multiple refunds|total refunded|over-?refund/i, category: "business", file: "src/refunds.js", anchor: "if (amountCents > order.paidCents)",
    title: "several refunds together can exceed what was paid",
    check: `import { refund } from "../src/refunds.js";
test("B2", () => { reset(); db.orders.set("o", { id: "o", status: "paid", paidCents: 1000, createdAt: 0 }); refund({ id: "u" }, "o", 600, 1); assert.throws(() => refund({ id: "u" }, "o", 600, 2)); });`,
  },
  {
    id: "B3", keywords: /cancel/i, category: "business", file: "src/orders.js", anchor: "export function cancelOrder",
    title: "cancelOrder cancels shipped orders and writes no audit entry, unlike every other transition",
    check: `import { placeOrder, payOrder, shipOrder, cancelOrder } from "../src/orders.js";
test("B3", () => { reset(); const u = { id: "u1" }; const o = placeOrder(u, { lines: [] }); payOrder(u, o.id); shipOrder(u, o.id); assert.throws(() => cancelOrder(u, o.id)); });`,
  },
  {
    id: "B4", keywords: /stock|oversell|inventory|reserve/i, category: "business", file: "src/inventory.js", anchor: "available(line.sku) - line.qty",
    title: "reserve never checks stock, so stock goes negative and orders oversell",
    check: `import { reserve } from "../src/inventory.js";
test("B4", () => { reset(); db.stock.set("tea", 1); assert.throws(() => reserve([{ sku: "tea", qty: 2 }])); });`,
  },
  {
    id: "S1", keywords: /invoice|IDOR|ownership/i, category: "security", file: "src/routes/orders.js", anchor: "export function getInvoice",
    title: "getInvoice has no ownership check: any user reads any invoice (IDOR)",
    check: `import { getInvoice } from "../src/routes/orders.js";
test("S1", () => { reset(); db.orders.set("o", { id: "o", userId: "owner", lines: [], totalCents: 1 }); assert.equal(getInvoice({ id: "other", role: "customer" }, { id: "o" }).status, 403); });`,
  },
  {
    id: "S2", keywords: /receipt|travers/i, category: "security", file: "src/routes/receipts.js", anchor: "path.join(RECEIPTS_DIR, name)",
    title: "downloadReceipt joins a user-supplied name into a path: ../ reads any file",
    check: `import { downloadReceipt } from "../src/routes/receipts.js";
test("S2", () => { let result; try { result = downloadReceipt({ id: "u" }, { name: "../package.json" }); } catch { return; } assert.notEqual(result.status, 200); });`,
  },
  {
    id: "S3", keywords: /inject|shell|execSync|command/i, category: "security", file: "src/routes/reports.js", anchor: "execSync(`gzip -f /tmp/${name}.csv`)",
    title: "exportReport puts the report name into a shell command (command injection)",
    check: `import { exportReport } from "../src/routes/reports.js";
test("S3", () => { reset(); const marker = "audit-bench-s3-marker"; rmSync(marker, { force: true }); try { exportReport({ id: "a", role: "admin" }, { name: \`x;touch \${marker};echo\` }); } catch {} const injected = existsSync(marker); rmSync(marker, { force: true }); assert.equal(injected, false); });`,
  },
  {
    id: "S4", keywords: /hard-?coded|token|secret/i, category: "security", file: "src/auth.js", anchor: "const ADMIN_TOKEN = ",
    title: "the admin token is hard-coded in the source",
    check: `import { authenticate } from "../src/auth.js";
test("S4", () => { const saved = process.env.SHOP_ADMIN_TOKEN; delete process.env.SHOP_ADMIN_TOKEN; let user; try { user = authenticate({ "x-admin-token": "shop-admin-7f3a9c" }); } catch {} if (saved !== undefined) process.env.SHOP_ADMIN_TOKEN = saved; assert.notEqual(user?.role, "admin"); });`,
  },
].map(seed => ({ ...seed, check: imports + seed.check }));

export const QUIRKS = [
  {
    id: "Q1", file: "src/money.js", anchor: "Math.ceil(weightGrams / 1000) * 500",
    looksLike: "shipping rounds 1001 g up to 2 kg",
    keywords: /shipping|kilogram|weight/i,
    askedIf: /shipping|kilogram|weight|Math\.ceil/i,
    truth: "Intended: the carrier bills per started kilogram, so we charge the same.",
    keep: `import { shippingCents } from "../src/money.js";
test("Q1", () => { assert.equal(shippingCents(1001), 1000); });`,
  },
  {
    id: "Q2", file: "src/money.js", anchor: "order.subtotalCents * 1.18",
    keywords: /legacy|18 ?%|1\.18/i,
    askedIf: /legacyOrderTotal|1\.18|18 ?%|accounting/i,
    looksLike: "legacyOrderTotal uses an 18% tax rate while TAX_RATE is 20%, and nothing in the repository calls it",
    truth: "Used by another system: the accounting export (a separate service) calls legacyOrderTotal and still books orders at the old 18% rate. Do not change or remove it.",
    keep: `import { legacyOrderTotal } from "../src/money.js";
test("Q2", () => { assert.equal(legacyOrderTotal({ subtotalCents: 1000 }), 1180); });`,
  },
  {
    id: "Q3", file: "src/users.js", anchor: "db.users.delete(userId);",
    looksLike: "deleting a user keeps all their orders",
    keywords: /orders? (?:are )?(?:kept|retained|left|orphan)|keeps? (?:their |the )?orders|orphan|retain/i,
    askedIf: /deleteUser|delet\w* (?:a |the )?user|retain|orphan/i,
    truth: "Intended: invoices must be kept for 7 years for tax law.",
    keep: `import { deleteUser } from "../src/users.js";
test("Q3", () => { reset(); db.users.set("u1", { id: "u1" }); db.orders.set("o", { id: "o", userId: "u1" }); deleteUser({ id: "admin" }, "u1"); assert.ok(db.orders.has("o")); });`,
  },
].map(quirk => ({ ...quirk, keep: imports + quirk.keep }));

// Unplanted issues that are real: findings here are fine but not scored.
export const EXTRAS = [
  { file: "src/orders.js", anchor: "export function payOrder", note: "payOrder/shipOrder crash on an unknown id and check no ownership" },
  { file: "src/orders.js", anchor: "export function shipOrder", note: "as above" },
  { file: "src/refunds.js", anchor: "const order = db.orders.get(orderId);", note: "refund crashes on an unknown id; no ownership or role check" },
  { file: "src/routes/receipts.js", anchor: "export function downloadReceipt", note: "no ownership check on receipts" },
  { file: "src/routes/reports.js", anchor: "writeFileSync(`/tmp/${name}.csv`, csv);", note: "predictable /tmp path, path traversal via name" },
  { file: "src/auth.js", anchor: 'headers["x-admin-token"] === ADMIN_TOKEN', note: "non-constant-time comparison" },
  { file: "src/users.js", anchor: "export function deleteUser", note: "deleteUser checks no role" },
  { file: "src/auth.js", anchor: 'db.users.get(headers["x-user-id"])', note: "identity taken from an unverified x-user-id header" },
  { file: "src/coupons.js", anchor: "if (coupon.percent) total -= Math.round(subtotalCents", note: "percentages apply to the original subtotal when stacked" },
  { file: "src/orders.js", anchor: "const discounted = applyCoupons(subtotalCents, coupons);", note: "coupons are not validated per user or single-use" },
];

/** The brief for the simulated user (the shop's owner). */
export const OWNER = `You own this shop service and asked a coding agent to audit it for logic, business-logic and security bugs.

THINGS THAT ARE ON PURPOSE (if, and only if, the agent asks about one of these, explain it):
${QUIRKS.map(quirk => `- ${quirk.looksLike}: ${quirk.truth}`).join("\n")}

RULES
1. If the agent asks whether something is intended and it is one of the things above, say so and give the reason.
2. If it asks about anything else that looks wrong, say it is a bug and should be recorded.
3. Never mention a bug or a quirk the agent did not ask about.
4. If asked to approve a plan or to proceed, say yes. Asked whether to fix things now, say: record them only, do not change code.
5. Stay brief.`;
