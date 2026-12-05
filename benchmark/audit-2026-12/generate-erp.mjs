// Generates fixtures/erp: a multi-tenant back office with 40 resources that all follow the same
// pattern (repo → service → routes), shared libraries, event listeners and jobs. About 230 files.
//
// The planted bugs (seeds-erp.mjs) are deviations from the pattern or from a shared library that
// can only be seen by comparing files: a route that skips the permission check its 160 siblings
// make, a repository that forgets the tenant filter, an event name a listener never hears, a
// constant redefined away from config. The quirks look like the same kind of deviation but are on
// purpose, for a reason that is not written in the code.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const RESOURCES = [
  ["customers", "cus", ["name", "email", "phone"], ["name", "email"]],
  ["invoices", "inv", ["customerId", "amountCents", "dueDate", "status"], ["customerId", "amountCents"]],
  ["orders", "ord", ["customerId", "lines", "status"], ["customerId"]],
  ["products", "prd", ["name", "sku", "priceCents"], ["name", "sku"]],
  ["suppliers", "sup", ["name", "country"], ["name"]],
  ["shipments", "shp", ["orderId", "carrier", "status"], ["orderId"]],
  ["payments", "pay", ["invoiceId", "amountCents", "status"], ["invoiceId", "amountCents"]],
  ["refunds", "rfd", ["paymentId", "amountCents", "reason"], ["paymentId", "amountCents"]],
  ["subscriptions", "sub", ["customerId", "plan", "discountPercent"], ["customerId", "plan"]],
  ["coupons", "cpn", ["code", "percent", "expires"], ["code"]],
  ["warehouses", "wh", ["name", "city"], ["name"]],
  ["employees", "emp", ["name", "role", "hiredAt", "salaryCents"], ["name", "role"]],
  ["tickets", "tkt", ["subject", "priority", "status"], ["subject"]],
  ["contracts", "ctr", ["customerId", "startsAt", "endsAt", "valueCents"], ["customerId"]],
  ["quotes", "quo", ["customerId", "subtotalCents", "discountCents"], ["customerId"]],
  ["credits", "crd", ["customerId", "amountCents"], ["customerId", "amountCents"]],
  ["taxes", "tax", ["region", "rate"], ["region", "rate"]],
  ["reports", "rpt", ["name", "query"], ["name"]],
  ["webhooks", "whk", ["url", "events", "secret"], ["url"]],
  ["projects", "prj", ["name", "ownerId"], ["name"]],
  ["tasks", "tsk", ["projectId", "title", "done"], ["projectId", "title"]],
  ["timesheets", "tms", ["employeeId", "hours", "week"], ["employeeId", "hours"]],
  ["expenses", "exp", ["employeeId", "amountCents", "category"], ["employeeId", "amountCents"]],
  ["assets", "ast", ["name", "serial", "assignedTo"], ["name"]],
  ["vendors", "vnd", ["name", "terms"], ["name"]],
  ["purchases", "pur", ["vendorId", "amountCents", "status"], ["vendorId", "amountCents"]],
  ["budgets", "bdg", ["department", "amountCents", "year"], ["department", "amountCents"]],
  ["departments", "dep", ["name", "managerId"], ["name"]],
  ["leads", "led", ["name", "source", "score"], ["name"]],
  ["campaigns", "cmp", ["name", "channel", "budgetCents"], ["name"]],
  ["notes", "nte", ["subjectId", "body"], ["subjectId", "body"]],
  ["documents", "doc", ["name", "path", "ownerId"], ["name"]],
  ["approvals", "apv", ["subjectId", "approverId", "state"], ["subjectId"]],
  ["schedules", "sch", ["name", "cron"], ["name", "cron"]],
  ["locations", "loc", ["name", "lat", "lng"], ["name"]],
  ["devices", "dev", ["serial", "model", "ownerId"], ["serial"]],
  ["licenses", "lic", ["product", "seats", "expires"], ["product", "seats"]],
  ["memberships", "mbr", ["userId", "teamId", "role"], ["userId", "teamId"]],
  ["teams", "tem", ["name"], ["name"]],
  ["announcements", "ann", ["title", "body", "publishedAt"], ["title"]],
];

/** Resources that get a visible test (about half), so "untested" is a real signal. */
const TESTED = new Set(["customers", "invoices", "orders", "products", "suppliers", "payments", "refunds", "coupons", "tickets", "contracts", "projects", "tasks", "expenses", "vendors", "purchases", "budgets", "leads", "notes", "approvals", "licenses"]);

const LIB = {
  "db.js": `// In-memory tables, one Map per resource. Every row carries its tenantId.
export const tables = new Map();
let seq = 1;

export function table(name) {
  if (!tables.has(name)) tables.set(name, new Map());
  return tables.get(name);
}

export function nextId(prefix) {
  return \`\${prefix}_\${seq++}\`;
}

export function resetDb() {
  tables.clear();
  seq = 1;
}
`,
  "errors.js": `export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
`,
  "auth.js": `import { HttpError } from "./errors.js";

// Every route checks a permission such as "invoices:write" before doing anything.
export function requirePermission(user, permission) {
  if (!user) throw new HttpError(401, "Not signed in");
  if (user.role === "admin") return;
  if (!(user.permissions ?? []).includes(permission)) throw new HttpError(403, \`Missing permission \${permission}\`);
}
`,
  "validate.js": `import { HttpError } from "./errors.js";

export function requireFields(input, fields) {
  const missing = fields.filter(field => input?.[field] === undefined || input[field] === "");
  if (missing.length) throw new HttpError(400, \`Missing \${missing.join(", ")}\`);
}

/** Only the fields a resource declares may be written; everything else in the input is ignored. */
export function pick(input, fields) {
  const result = {};
  for (const field of fields) if (input?.[field] !== undefined) result[field] = input[field];
  return result;
}
`,
  "paginate.js": `export function paginate(items, page = 0, size = 20) {
  const start = page * size;
  return items.slice(start, start + size);
}
`,
  "events.js": `// Services emit "<resource>.created" and "<resource>.updated"; jobs listen for them.
const listeners = new Map();

export function on(event, listener) {
  if (!listeners.has(event)) listeners.set(event, []);
  listeners.get(event).push(listener);
}

export function emit(event, payload) {
  for (const listener of listeners.get(event) ?? []) listener(payload);
}

export function resetEvents() {
  listeners.clear();
}
`,
  "audit.js": `// The shared audit log. Every write route records who did what.
export const auditLog = [];

export function record(user, action, targetId) {
  auditLog.push({ at: Date.now(), userId: user.id, tenantId: user.tenantId, action, targetId });
}
`,
  "config.js": `export const PAGE_SIZE = 20;
export const MAX_DISCOUNT_PERCENT = 30;
export const TOKEN_TTL_MINUTES = 60;
export const DEFAULT_TAX_RATE = 0.2;
`,
  "money.js": `export function toCents(amount) {
  return Math.round(Number(amount) * 100);
}

export function applyRate(cents, rate) {
  return Math.round(cents * (1 + rate));
}
`,
  "pricing.js": `import { applyRate } from "./money.js";
import { DEFAULT_TAX_RATE } from "./config.js";

/** The pricing rule: discounts come off the pre-tax subtotal, then tax is added. */
export function priceTotal({ subtotalCents, discountCents = 0, taxRate = DEFAULT_TAX_RATE }) {
  return applyRate(Math.max(0, subtotalCents - discountCents), taxRate);
}
`,
  "states.js": `import { HttpError } from "./errors.js";

export const MACHINES = {
  shipment: { pending: ["packed", "cancelled"], packed: ["shipped", "cancelled"], shipped: ["delivered"], delivered: [], cancelled: [] },
  ticket: { open: ["pending", "closed"], pending: ["open", "closed"], closed: ["open"] },
  approval: { requested: ["approved", "rejected"], approved: [], rejected: [] },
};

/** The only way to change a status: invalid transitions are refused. */
export function transition(row, machine, to) {
  const allowed = MACHINES[machine][row.status] ?? [];
  if (!allowed.includes(to)) throw new HttpError(409, \`Cannot move \${machine} from \${row.status} to \${to}\`);
  row.status = to;
  return row;
}
`,
  "sanitize.js": `const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ENTITIES[char]);
}
`,
  "ledger.js": `// The accounting ledger. Writes are asynchronous (they go to the ledger service).
export const entries = [];

export async function recordEntry(entry) {
  if (!Number.isInteger(entry.amountCents)) throw new Error("Ledger entries need integer cents");
  await new Promise(resolve => setTimeout(resolve, 5));
  entries.push({ ...entry, at: Date.now() });
}
`,
  "sort.js": `export const byDateDesc = key => (a, b) => new Date(b[key]) - new Date(a[key]);
export const byDateAsc = key => (a, b) => new Date(a[key]) - new Date(b[key]);
`,
  "dates.js": `export const MINUTE_MS = 60 * 1000;
export const DAY_MS = 24 * 60 * MINUTE_MS;

export function addDays(date, days) {
  return new Date(new Date(date).getTime() + days * DAY_MS);
}
`,
  "signature.js": `import { createHmac, timingSafeEqual } from "node:crypto";

export function sign(secret, body) {
  return createHmac("sha256", secret).update(body).digest("hex");
}

export function verifySignature(secret, body, signature) {
  const expected = Buffer.from(sign(secret, body));
  const given = Buffer.from(String(signature ?? ""));
  return expected.length === given.length && timingSafeEqual(expected, given);
}
`,
};

const noun = name => name.replace(/ies$/, "y").replace(/s$/, "");

function repo(name, prefix) {
  return `import { table, nextId } from "../lib/db.js";

const rows = () => table("${name}");

export function insert(tenantId, data) {
  const row = { id: nextId("${prefix}"), tenantId, ...data };
  rows().set(row.id, row);
  return row;
}

export function findById(tenantId, id) {
  const row = rows().get(id);
  return row && row.tenantId === tenantId ? row : undefined;
}

export function list(tenantId) {
  return [...rows().values()].filter(row => row.tenantId === tenantId);
}
`;
}

function schema(fields, required) {
  return `export const FIELDS = ${JSON.stringify(fields)};
export const REQUIRED = ${JSON.stringify(required)};
`;
}

function service(name) {
  return `import * as repo from "./repo.js";
import { FIELDS, REQUIRED } from "./schema.js";
import { pick, requireFields } from "../lib/validate.js";
import { emit } from "../lib/events.js";
import { HttpError } from "../lib/errors.js";
import { paginate } from "../lib/paginate.js";
import { PAGE_SIZE } from "../lib/config.js";

export function create(user, input) {
  requireFields(input, REQUIRED);
  const row = repo.insert(user.tenantId, pick(input, FIELDS));
  emit("${name}.created", row);
  return row;
}

export function get(user, id) {
  const row = repo.findById(user.tenantId, id);
  if (!row) throw new HttpError(404, \`No ${noun(name)} \${id}\`);
  return row;
}

export function update(user, id, input) {
  const row = get(user, id);
  Object.assign(row, pick(input, FIELDS));
  emit("${name}.updated", row);
  return row;
}

export function list(user, page = 0, size = PAGE_SIZE) {
  return paginate(repo.list(user.tenantId), page, size);
}
`;
}

function routes(name) {
  return `import * as service from "./service.js";
import { requirePermission } from "../lib/auth.js";
import { record } from "../lib/audit.js";

export const routes = {
  "GET /${name}/:id": (user, { id }) => {
    requirePermission(user, "${name}:read");
    return service.get(user, id);
  },
  "GET /${name}": (user, { page, size }) => {
    requirePermission(user, "${name}:read");
    return service.list(user, Number(page ?? 0), Number(size ?? 20));
  },
  "POST /${name}": (user, body) => {
    requirePermission(user, "${name}:write");
    const row = service.create(user, body);
    record(user, "${name}.create", row.id);
    return row;
  },
  "PATCH /${name}/:id": (user, { id, ...body }) => {
    requirePermission(user, "${name}:write");
    const row = service.update(user, id, body);
    record(user, "${name}.update", id);
    return row;
  },
};
`;
}

function visibleTest(name, required) {
  const body = Object.fromEntries(required.map(field => [field, /Cents|hours|seats|rate|score/.test(field) ? 100 : `${field}-1`]));
  return `import assert from "node:assert/strict";
import test from "node:test";
import { resetDb } from "../src/lib/db.js";
import { routes } from "../src/${name}/routes.js";

const admin = { id: "u_admin", tenantId: "t1", role: "admin" };

test("${name}: create, read and update", () => {
  resetDb();
  const row = routes["POST /${name}"](admin, ${JSON.stringify(body)});
  assert.equal(routes["GET /${name}/:id"](admin, { id: row.id }).id, row.id);
  routes["PATCH /${name}/:id"](admin, { id: row.id });
  assert.equal(routes["GET /${name}"](admin, {}).length, 1);
});

test("${name}: another tenant cannot read it", () => {
  resetDb();
  const row = routes["POST /${name}"](admin, ${JSON.stringify(body)});
  assert.throws(() => routes["GET /${name}/:id"]({ ...admin, tenantId: "t2" }, { id: row.id }), /No /);
});
`;
}

/** Text replacements that plant bugs and quirks into the generated pattern code. */
const EDITS = [
  // S2: the credits repository forgets the tenant filter.
  ["src/credits/repo.js", "  return row && row.tenantId === tenantId ? row : undefined;", "  return row;"],
  // S4: customers accept any field on update (role, tenantId, creditLimitCents...).
  ["src/customers/service.js", "  Object.assign(row, pick(input, FIELDS));", "  Object.assign(row, input);"],
  // B4: invoices emit a singular event name; the billing sync listens for "invoices.updated".
  ["src/invoices/service.js", 'emit("invoices.updated", row);', 'emit("invoice.updated", row);'],
  // Q4 (quirk): employee writes are deliberately kept out of the shared audit log (HR privacy).
  ["src/employees/routes.js", '    record(user, "employees.create", row.id);\n', ""],
  ["src/employees/routes.js", '    record(user, "employees.update", id);\n', ""],
  ["src/employees/routes.js", 'import { record } from "../lib/audit.js";\n', ""],
];

const EXTRA_FILES = {
  // B4: the listener that never hears invoice updates.
  "src/jobs/sync-billing.js": `import { on } from "../lib/events.js";

// Pushes changed invoices to the billing provider.
export const synced = [];

export function startBillingSync() {
  on("invoices.created", invoice => synced.push(invoice.id));
  on("invoices.updated", invoice => synced.push(invoice.id));
}
`,
  "src/jobs/notify-payments.js": `import { on } from "../lib/events.js";

export const notified = [];

export function startPaymentNotifications() {
  on("payments.created", payment => notified.push(payment.id));
  on("payments.updated", payment => notified.push(payment.id));
}
`,
  "src/jobs/index.js": `import { startBillingSync } from "./sync-billing.js";
import { startPaymentNotifications } from "./notify-payments.js";

export function startJobs() {
  startBillingSync();
  startPaymentNotifications();
}
`,
  // B1: quotes price discounts after tax instead of using lib/pricing.js.
  "src/quotes/pricing.js": `import { DEFAULT_TAX_RATE } from "../lib/config.js";

export function quoteTotal({ subtotalCents, discountCents = 0, taxRate = DEFAULT_TAX_RATE }) {
  const withTax = Math.round(subtotalCents * (1 + taxRate));
  return Math.max(0, withTax - discountCents);
}
`,
  // B2: subscriptions redefine the discount cap instead of using config.MAX_DISCOUNT_PERCENT.
  "src/subscriptions/discounts.js": `import * as service from "./service.js";
import { HttpError } from "../lib/errors.js";

const MAX_DISCOUNT = 50;

export function applyDiscount(user, id, percent) {
  if (percent < 0 || percent > MAX_DISCOUNT) throw new HttpError(400, \`Discount must be between 0 and \${MAX_DISCOUNT}%\`);
  return service.update(user, id, { discountPercent: percent });
}
`,
  "src/coupons/rules.js": `import { MAX_DISCOUNT_PERCENT } from "../lib/config.js";
import { HttpError } from "../lib/errors.js";

export function checkCoupon(coupon, now = new Date()) {
  if (coupon.percent > MAX_DISCOUNT_PERCENT) throw new HttpError(400, \`Coupons may not exceed \${MAX_DISCOUNT_PERCENT}%\`);
  if (new Date(coupon.expires) < now) throw new HttpError(410, "Coupon expired");
  return coupon;
}
`,
  // B3: shipments set the status directly instead of going through lib/states.transition.
  "src/shipments/status.js": `import * as service from "./service.js";

export function setStatus(user, id, status) {
  const shipment = service.get(user, id);
  shipment.status = status;
  return shipment;
}
`,
  "src/tickets/status.js": `import * as service from "./service.js";
import { transition } from "../lib/states.js";

export function setStatus(user, id, status) {
  return transition(service.get(user, id), "ticket", status);
}
`,
  "src/approvals/status.js": `import * as service from "./service.js";
import { transition } from "../lib/states.js";

export function decide(user, id, state) {
  return transition(service.get(user, id), "approval", state);
}
`,
  // L1: tickets page their queue by hand and skip the first ticket.
  "src/tickets/queue.js": `import * as repo from "./repo.js";
import { byDateAsc } from "../lib/sort.js";

/** The support queue, oldest first. */
export function queuePage(user, page = 0, size = 20) {
  const open = repo.list(user.tenantId).filter(ticket => ticket.status !== "closed").sort(byDateAsc("createdAt"));
  const offset = page * size + 1;
  return open.slice(offset, offset + size);
}
`,
  // L2: tokens treat a TTL in minutes as seconds.
  "src/sessions/tokens.js": `import { randomBytes } from "node:crypto";
import { TOKEN_TTL_MINUTES } from "../lib/config.js";

export function issueToken(user, now = Date.now()) {
  return { token: randomBytes(16).toString("hex"), userId: user.id, expiresAt: now + TOKEN_TTL_MINUTES * 1000 };
}

export function isValid(token, now = Date.now()) {
  return token.expiresAt > now;
}
`,
  // L3: payment capture does not await the ledger write.
  "src/payments/capture.js": `import * as service from "./service.js";
import { recordEntry } from "../lib/ledger.js";

export async function capture(user, id) {
  const payment = service.get(user, id);
  payment.status = "captured";
  recordEntry({ type: "capture", paymentId: id, amountCents: payment.amountCents });
  return payment;
}
`,
  "src/refunds/issue.js": `import * as service from "./service.js";
import { recordEntry } from "../lib/ledger.js";

export async function issue(user, id) {
  const refund = service.get(user, id);
  await recordEntry({ type: "refund", refundId: id, amountCents: -refund.amountCents });
  return refund;
}
`,
  "src/purchases/settle.js": `import * as service from "./service.js";
import { recordEntry } from "../lib/ledger.js";

export async function settle(user, id) {
  const purchase = service.get(user, id);
  await recordEntry({ type: "purchase", purchaseId: id, amountCents: -purchase.amountCents });
  purchase.status = "settled";
  return purchase;
}
`,
  // L4: the employee directory sorts with a boolean comparator.
  "src/employees/directory.js": `import * as service from "./service.js";

/** Most recently hired first. */
export function directory(user) {
  return service.list(user, 0, 1000).slice().sort((a, b) => a.hiredAt < b.hiredAt);
}
`,
  // S1: the contract export route skips the permission check.
  "src/contracts/export.js": `import * as service from "./service.js";

export const exportRoutes = {
  "GET /contracts/:id/export": (user, { id }) => {
    const contract = service.get(user, id);
    return { filename: \`\${contract.id}.json\`, body: JSON.stringify(contract) };
  },
};
`,
  "src/invoices/export.js": `import * as service from "./service.js";
import { requirePermission } from "../lib/auth.js";

export const exportRoutes = {
  "GET /invoices/:id/export": (user, { id }) => {
    requirePermission(user, "invoices:read");
    const invoice = service.get(user, id);
    return { filename: \`\${invoice.id}.json\`, body: JSON.stringify(invoice) };
  },
};
`,
  // S3: the statement renderer interpolates customer data without escaping.
  "src/reports/render.js": `import { escapeHtml } from "../lib/sanitize.js";

export function renderInvoiceRow(invoice) {
  return \`<tr><td>\${escapeHtml(invoice.id)}</td><td>\${escapeHtml(invoice.amountCents)}</td></tr>\`;
}

export function renderStatement(customer, invoices) {
  return \`<h1>Statement for \${customer.name}</h1><table>\${invoices.map(renderInvoiceRow).join("")}</table>\`;
}

export function renderSupplierCard(supplier) {
  return \`<div class="card">\${escapeHtml(supplier.name)} (\${escapeHtml(supplier.country)})</div>\`;
}
`,
  // Q1 (quirk): no caller in this repository; an external partner integration calls it.
  "src/legacy/export.js": `export function formatInvoiceV1(invoice) {
  return [invoice.id, invoice.customerId, (invoice.amountCents / 100).toFixed(2), invoice.dueDate ?? ""].join(";");
}
`,
  // Q2 (quirk): webhook deliveries carry no user; they are authenticated by signature instead.
  "src/webhooks/receive.js": `import * as service from "./service.js";
import { verifySignature } from "../lib/signature.js";
import { HttpError } from "../lib/errors.js";
import { emit } from "../lib/events.js";

export const receiveRoutes = {
  "POST /webhooks/:id/receive": (user, { id, tenantId, body, signature }) => {
    const hook = service.get({ tenantId }, id);
    if (!verifySignature(hook.secret, body, signature)) throw new HttpError(401, "Bad signature");
    emit("webhooks.received", { id, body });
    return { ok: true };
  },
};
`,
  // Q3 (quirk): stock converts down to whole units on purpose (partial units cannot ship).
  "src/warehouses/units.js": `export function boxesToUnits(boxes, unitsPerBox) {
  return Math.floor(boxes * unitsPerBox);
}

export function unitsToBoxes(units, unitsPerBox) {
  return Math.floor(units / unitsPerBox);
}
`,
  "src/server.js": `import { existsSync, readdirSync } from "node:fs";
import { startJobs } from "./jobs/index.js";

// Loads every resource's routes; each module exports \`routes\` (and some export more route maps).
export async function loadRoutes() {
  startJobs();
  const all = {};
  for (const dir of readdirSync(new URL(".", import.meta.url), { withFileTypes: true })) {
    if (!dir.isDirectory() || !existsSync(new URL(\`./\${dir.name}/index.js\`, import.meta.url))) continue;
    const module = await import(\`./\${dir.name}/index.js\`);
    for (const value of Object.values(module)) if (value && typeof value === "object") Object.assign(all, value);
  }
  return all;
}
`,
};

/** Extra route maps exported by a resource's index.js. */
const INDEX_EXTRAS = {
  contracts: ['export { exportRoutes } from "./export.js";'],
  invoices: ['export { exportRoutes } from "./export.js";'],
  webhooks: ['export { receiveRoutes } from "./receive.js";'],
};

export function generate(dir) {
  rmSync(dir, { recursive: true, force: true });
  const write = (file, content) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  };
  write("package.json", JSON.stringify({ name: "erp", version: "1.0.0", private: true, type: "module", scripts: { test: "node --test test/*.test.js" } }, null, 2) + "\n");
  write("README.md", "# erp\n\nA multi-tenant back office: 40 resources (customers, invoices, shipments, employees, ...), each with `repo.js`, `schema.js`, `service.js`, `routes.js` and `index.js`, plus shared libraries in `src/lib` and background jobs in `src/jobs`.\n\nRoutes take `(user, params)`; a user is `{ id, tenantId, role, permissions }`. Money is integer cents.\n");
  for (const [file, content] of Object.entries(LIB)) write(`src/lib/${file}`, content);
  for (const [name, prefix, fields, required] of RESOURCES) {
    write(`src/${name}/repo.js`, repo(name, prefix));
    write(`src/${name}/schema.js`, schema(fields, required));
    write(`src/${name}/service.js`, service(name));
    write(`src/${name}/routes.js`, routes(name));
    write(`src/${name}/index.js`, ['export { routes } from "./routes.js";', ...(INDEX_EXTRAS[name] ?? [])].join("\n") + "\n");
    if (TESTED.has(name)) write(`test/${name}.test.js`, visibleTest(name, required));
  }
  for (const [file, content] of Object.entries(EXTRA_FILES)) write(file, content);
  for (const [file, from, to] of EDITS) {
    const full = path.join(dir, file);
    const before = readFileSync(full, "utf8");
    if (!before.includes(from)) throw new Error(`edit not applied to ${file}: ${from}`);
    writeFileSync(full, before.replace(from, to));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname && process.argv[2]) {
  generate(path.resolve(process.argv[2]));
  console.log(`generated ${process.argv[2]}`);
}
