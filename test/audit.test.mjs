/**
 * The audit: model-free rules, the findings log that remembers answers, and proof by test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runHook } from '../dist/hooks/index.js';
import { runRules, scanArea, answerFinding, dismissFinding, recordFinding, proveFinding, listFindings, inventoryFor, markReviewed } from '../dist/audit/index.js';

const RESOURCES = ['orders', 'invoices', 'products', 'users', 'credits', 'notes'];

async function project(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-audit-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (file, content) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content); };
  await write('package.json', '{"type":"module"}\n');
  await write('src/lib/config.js', 'export const MAX_DISCOUNT_PERCENT = 30;\nexport const TOKEN_TTL_MINUTES = 60;\n');
  await write('src/lib/ledger.js', 'export async function recordEntry(entry) { await null; return entry; }\n');
  await write('src/jobs/billing.js', 'import { on } from "../lib/events.js";\nexport function start() {\n  on("invoices.updated", () => {});\n}\n');
  for (const name of RESOURCES) {
    const tenant = name === 'credits' ? '' : ' && row.tenantId === tenantId';
    await write(`src/${name}/repo.js`, `export function findById(tenantId, id) {\n  const row = rows().get(id);\n  return row${tenant} ? row : undefined;\n}\n`);
    const event = name === 'invoices' ? 'invoice.updated' : `${name}.updated`;
    await write(`src/${name}/service.js`, `import { emit } from "../lib/events.js";\nexport function update(user, id, input) {\n  const row = get(user, id);\n  Object.assign(row, pick(input, FIELDS));\n  emit("${event}", row);\n  return row;\n}\n`);
    const check = name === 'notes' ? '' : `    requirePermission(user, "${name}:read");\n`;
    await write(`src/${name}/routes.js`, `export const routes = {\n  "GET /${name}/:id": (user, { id }) => {\n${check}    return service.get(user, id);\n  },\n};\n`);
  }
  await write('src/billing/discounts.js', 'const MAX_DISCOUNT = 50;\nexport function ok(p) { return p <= MAX_DISCOUNT; }\n');
  await write('src/billing/capture.js', 'import { recordEntry } from "../lib/ledger.js";\nexport async function capture(p) {\n  recordEntry({ p });\n  return p;\n}\n');
  // A Promise's resolve shares a name with an async `resolve` elsewhere (a Node loader hook): not a finding.
  await write('src/lib/loader.js', 'export async function resolve(spec) { return spec; }\n');
  await write('src/lib/http.js', 'export async function post(url) { await null; return url; }\n');
  await write('src/lib/api.js', 'import * as ledger from "./ledger.js";\nexport function mount(router, handler) {\n  router.post("/x", handler);\n  ledger.recordEntry({});\n}\n');
  await write('src/lib/fetch.js', 'export function get() {\n  return new Promise((resolve) => {\n    resolve(1);\n  });\n}\n');
  await write('src/misc/util.js', [
    'import { execSync } from "node:child_process";',
    'import { TOKEN_TTL_MINUTES } from "../lib/config.js";',
    'const API_TOKEN = "abcdef123456";',
    'export const expires = now => now + TOKEN_TTL_MINUTES * 1000;',
    'export const newest = list => list.sort((a, b) => a.at < b.at);',
    'export const page = (items, page, size) => items.slice(page * size + 1, page * size + size);',
    'export const zip = name => execSync(`gzip ${name}`);',
    'export const card = customer => `<h1>${customer.name}</h1>`;',
    '',
  ].join('\n'));
  return { root, write };
}

const files = () => [...RESOURCES.flatMap(name => [`src/${name}/repo.js`, `src/${name}/service.js`, `src/${name}/routes.js`]), 'src/lib/config.js', 'src/lib/ledger.js', 'src/jobs/billing.js', 'src/billing/discounts.js', 'src/billing/capture.js', 'src/misc/util.js', 'src/lib/loader.js', 'src/lib/fetch.js', 'src/lib/http.js', 'src/lib/api.js'];

test('rules: peer deviations, drift, events and single-file patterns, without a model', async t => {
  const { root } = await project(t);
  const found = await runRules(root, files());
  const has = (rule, file, text) => found.some(finding => finding.rule === rule && finding.file === file && (!text || text.test(finding.title)));
  assert.ok(has('peer-deviation', 'src/credits/repo.js', /tenantId/), 'a lookup without the tenant filter its siblings use');
  assert.ok(has('peer-deviation', 'src/notes/routes.js', /requirePermission/), 'a route without the permission check');
  assert.ok(has('event-name-mismatch', 'src/invoices/service.js', /invoices\.updated/), 'an event nobody listens for, next to a near-identical listener');
  assert.ok(has('constant-drift', 'src/billing/discounts.js', /MAX_DISCOUNT_PERCENT = 30/));
  assert.ok(has('unawaited-async', 'src/billing/capture.js', /recordEntry/));
  assert.ok(!has('unawaited-async', 'src/lib/fetch.js'), 'a Promise resolve parameter is not the async resolve');
  assert.ok(!has('unawaited-async', 'src/lib/api.js', /`post`/), 'router.post is not the async post in http.js');
  assert.ok(has('unawaited-async', 'src/lib/api.js', /recordEntry/), 'a namespace import still counts');
  for (const rule of ['hardcoded-secret', 'unit-mismatch', 'boolean-comparator', 'pagination-off-by-one', 'shell-injection', 'unescaped-html']) assert.ok(has(rule, 'src/misc/util.js'), rule);
  // A deviation might be deliberate, so it carries a question; a sensitive one is high severity.
  const route = found.find(finding => finding.file === 'src/notes/routes.js');
  assert.equal(route.severity, 'high');
  assert.match(route.ask, /on purpose/);
  assert.equal(found.filter(finding => finding.file === 'src/orders/routes.js').length, 0, 'code that follows the pattern raises nothing');
});

test('findings log: answers are remembered for unchanged code and come back when it changes', async t => {
  const { root, write } = await project(t);
  let scan = await scanArea(root, 'all');
  const route = scan.active.find(finding => finding.file === 'src/notes/routes.js');
  assert.ok(scan.toAsk.some(item => item.id === route.id));
  await answerFinding(root, route.id, 'intended', { reason: 'notes are public' });
  scan = await scanArea(root, 'all');
  assert.ok(!scan.active.some(finding => finding.file === 'src/notes/routes.js'), 'not raised again');
  assert.deepEqual(scan.remembered.find(item => item.id === route.id), { id: route.id, title: route.title, status: 'intended', reason: 'notes are public' });
  // The code changes: the finding returns with the earlier answer, and asks again.
  await write('src/notes/routes.js', 'export const routes = {\n  "GET /notes/:id": (user, { id }) => {\n    return service.get(user, id) ?? null;\n  },\n};\n');
  scan = await scanArea(root, 'all');
  assert.equal(scan.reopened.length, 1);
  assert.match(scan.toAsk.find(item => item.id === scan.reopened[0]).question, /Earlier answer, before the code changed: intended: notes are public/);
  const summary = await readFile(path.join(root, '.graphward/findings/README.md'), 'utf8');
  assert.match(summary, /\| intended \|.*notes are public/);
});

test('answers must be the user\'s: checked against their AskUserQuestion pick when the hooks record it', async t => {
  const { root } = await project(t);
  const scan = await scanArea(root, 'all');
  const finding = scan.active.find(item => item.file === 'src/credits/repo.js');
  // A host without the hooks records nothing: the answer is kept, marked unverified.
  const other = scan.active.find(item => item.file === 'src/notes/routes.js');
  assert.equal((await answerFinding(root, other.id, 'bug')).answer.verified, false);
  await mkdir(path.join(root, '.graphward/.hooks-state'), { recursive: true });
  await appendFile(path.join(root, '.graphward/.hooks-state/user-answers.jsonl'), `${JSON.stringify({ kind: 'prompt', at: new Date().toISOString(), text: 'audit please' })}\n`);
  await assert.rejects(answerFinding(root, finding.id, 'bug', { question: finding.ask }), /has not answered/, 'with the hooks recording, an answer the user never gave is refused');
  await appendFile(path.join(root, '.graphward/.hooks-state/user-answers.jsonl'), `${JSON.stringify({ kind: 'ask', at: new Date().toISOString(), question: finding.ask, answer: 'Intended (say why)' })}\n`);
  await assert.rejects(answerFinding(root, finding.id, 'bug', { question: finding.ask }), /which is "intended", not "bug"/);
  const answered = await answerFinding(root, finding.id, 'intended', { question: finding.ask, reason: 'credits are shared across tenants' });
  assert.equal(answered.status, 'intended');
  assert.equal(answered.answer.verified, true);
  // Agents reword the question; one naming the finding's file still counts, and quoting the pick is fine.
  const route = scan.active.find(item => item.file === 'src/notes/routes.js');
  await appendFile(path.join(root, '.graphward/.hooks-state/user-answers.jsonl'), `${JSON.stringify({ kind: 'ask', at: new Date().toISOString(), question: 'GET /notes/:id (src/notes/routes.js) has no permission check. On purpose?', answer: 'Intended (say why): notes are public' })}\n`);
  const reworded = await answerFinding(root, route.id, 'intended', { reason: 'notes are public', quote: 'Intended (say why): notes are public' });
  assert.equal(reworded.status, 'intended');
  assert.equal(reworded.answer.verified, true);
});

test('record checks file and line; dismiss needs a reason; prove confirms, then marks fixed', async t => {
  const { root, write } = await project(t);
  await assert.rejects(recordFinding(root, { category: 'logic', severity: 'low', file: 'src/misc/util.js', line: 99, title: 'x' }), /has \d+ lines/);
  const { finding } = await recordFinding(root, { category: 'business', severity: 'medium', file: 'src/billing/discounts.js', line: 1, title: 'discount cap is 50, not 30', example: 'ok(40) → true; expected false' });
  assert.equal((await recordFinding(root, { category: 'business', severity: 'medium', file: 'src/billing/discounts.js', line: 1, title: 'same thing again' })).duplicate, true);
  // Asked before it was recorded: the answer still counts.
  await mkdir(path.join(root, '.graphward/.hooks-state'), { recursive: true });
  await appendFile(path.join(root, '.graphward/.hooks-state/user-answers.jsonl'), `${JSON.stringify({ kind: 'ask', at: new Date(Date.now() - 60_000).toISOString(), question: 'Is the 50% cap in src/misc/util.js on purpose?', answer: 'Bug: record it' })}\n`);
  const early = await recordFinding(root, { category: 'logic', severity: 'low', file: 'src/misc/util.js', line: 1, title: 'asked first' });
  assert.equal((await answerFinding(root, early.finding.id, 'bug')).answer.verified, true);
  await assert.rejects(dismissFinding(root, finding.id, ' '), /needs a reason/);
  await write('test/cap.test.js', 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { ok } from "../src/billing/discounts.js";\ntest("cap", () => assert.equal(ok(40), false));\n');
  let proof = await proveFinding(root, finding.id, 'test/cap.test.js');
  assert.equal(proof.passed, false);
  assert.equal(proof.finding.status, 'confirmed');
  await write('src/billing/discounts.js', 'const MAX_DISCOUNT = 30;\nexport function ok(p) { return p <= MAX_DISCOUNT; }\n');
  proof = await proveFinding(root, finding.id, 'test/cap.test.js');
  assert.equal(proof.finding.status, 'fixed');
  assert.ok(proof.finding.proof.failedAt && proof.finding.proof.passedAt);
  assert.equal((await listFindings(root, 'fixed')).length, 1);
});

test('route rules: routers without login, missing admin checks, request values in paths, secrets sent back, open prefixes', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-audit-routes-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (file, content) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content); };
  await write('package.json', '{"type":"module"}\n');
  await write('src/paths.js', 'import { join } from "node:path";\nexport function fileFor(id) {\n  return join("/data", `file-${id}.blob`);\n}\n');
  for (const name of ['notes', 'tags', 'users']) {
    await write(`src/${name}.js`, `import express from "express";\nimport { validateSessionMiddleware } from "./auth.js";\nconst app = express();\napp.use(validateSessionMiddleware);\napp.get("/", (req, res) => res.send([]));\nexport { app };\n`);
  }
  await write('src/bank.js', 'import express from "express";\nconst app = express();\napp.post("/accounts", async (req, res) => {\n  res.send(await accounts(req.body.token));\n});\nexport { app };\n');
  await write('src/secrets.js', [
    'import express from "express";', 'import { validateSessionMiddleware } from "./auth.js";', 'const app = express();', 'app.use(validateSessionMiddleware);',
    'app.post("/", (req, res) => {', '  if (!isAdmin(res.locals.user)) return res.sendStatus(403);', '  save(req.body);', '  res.send({ ok: true });', '});',
    'app.get("/:name", (req, res) => {', '  res.send(exists(req.params.name));', '});',
    'app.post("/password", (req, res) => {', '  changePassword(req.body.password);', '  res.send({ ok: true });', '});',
    'app.post("/config", (req, res) => {', '  const openIdConfig = load();', '  if (!isAdmin(res.locals.user)) return;', '  res.send({ data: openIdConfig, mode: settings.get("mode"), isConfigured: true });', '});',
    'export { app };', '',
  ].join('\n'));
  await write('src/files.js', [
    'import express from "express";', 'import fs from "node:fs/promises";', 'import { validateSessionMiddleware } from "./auth.js";', 'import { fileFor } from "./paths.js";', 'const app = express();', 'app.use(validateSessionMiddleware);',
    'app.post("/upload", async (req, res) => {', '  const fileId = req.headers["x-file-id"];', '  await fs.writeFile(fileFor(fileId), req.body);', '  res.send("ok");', '});',
    'app.post("/safe", async (req, res) => {', '  const fileId = req.headers["x-file-id"];', '  if (!/^[a-z0-9-]+$/.test(fileId)) return res.sendStatus(400);', '  await fs.writeFile(fileFor(fileId), req.body);', '  res.send("ok");', '});',
    'export function allowed(url, owner, repo, full, base) {', '  return url.pathname.startsWith(`/repos/${owner}/${repo}`) || url.pathname.startsWith(`/raw/${owner}/`) || full.startsWith(base);', '}',
    'export { app };', '',
  ].join('\n'));
  const files = ['src/paths.js', 'src/notes.js', 'src/tags.js', 'src/users.js', 'src/bank.js', 'src/secrets.js', 'src/files.js'];
  const found = await runRules(root, files);
  const of = (rule, file) => found.filter(finding => finding.rule === rule && finding.file === file);
  assert.equal(of('unauthenticated-router', 'src/bank.js').length, 1, 'a router with no login check, when the others have one');
  assert.match(of('unauthenticated-router', 'src/bank.js')[0].ask, /public on purpose/);
  assert.deepEqual(['src/notes.js', 'src/secrets.js', 'src/files.js'].flatMap(file => of('unauthenticated-router', file)), []);
  assert.deepEqual(of('admin-check-sibling', 'src/secrets.js').map(finding => finding.symbol).sort(), ['GET /:name', 'POST /password']);
  assert.equal(of('sensitive-action-without-role', 'src/secrets.js')[0].symbol, 'POST /password');
  const paths = of('request-to-path', 'src/files.js');
  assert.deepEqual(paths.map(finding => finding.symbol), ['POST /upload'], 'a checked ID is not reported');
  assert.match(paths[0].title, /fileId.*fileFor/);
  const sent = of('config-in-response', 'src/secrets.js');
  assert.deepEqual(sent.map(finding => finding.title), ['`POST /config` sends `openIdConfig` back to the caller'], 'not a method receiver or a flag');
  const prefixes = of('prefix-without-boundary', 'src/files.js').map(finding => finding.title);
  assert.equal(prefixes.length, 2, 'the open template and the directory check; `/raw/${owner}/` ends in a slash');
});

test('/graphward audit: the prompt hook runs the scan and hands the findings to the agent', async t => {
  const { root } = await project(t);
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' } }));
  const out = (await runHook('user-prompt-submit', root, { session_id: 's1', prompt: '/graphward audit all', cwd: root }, 'claude-code')).stdout;
  const note = JSON.parse(out).hookSpecificOutput.additionalContext;
  assert.match(note, /GraphWard audit scan of all \(\d+ files/);
  assert.match(note, /FND-\d+ high security src\/notes\/routes\.js:\d+/);
  assert.match(note, /ONE AskUserQuestion[\s\S]*Options: Bug: record it \|/);
  assert.doesNotMatch(note, /underspecified|spec_session/, 'no clarify or spec note for an audit');
  const log = JSON.parse(await readFile(path.join(root, '.graphward/findings/findings.json'), 'utf8'));
  assert.ok(log.findings.length > 0, 'the scan is in the findings log too');
});

test('access rules: unchecked ownership, shared users destroying, disabled users keeping sessions; the route checklist', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-audit-access-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (file, content) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content); };
  await write('package.json', '{"type":"module"}\n');
  await write('src/files.js', [
    'import express from "express";', 'import { validateSessionMiddleware } from "./session.js";', 'const app = express();', 'app.use(validateSessionMiddleware);',
    'app.post("/rename", (req, res) => {', '  const { fileId, name } = req.body;', '  files.rename(fileId, name);', '  res.send("ok");', '});',
    'app.get("/download", (req, res) => {', '  const fileId = req.headers["x-file-id"];', '  res.send(files.read(fileId));', '});',
    'app.post("/delete", (req, res) => {', '  const { fileId } = req.body;', '  const file = files.get(fileId);', '  if (file.owner !== res.locals.user_id) return res.sendStatus(403);', '  files.remove(fileId);', '  res.send("ok");', '});',
    'app.post("/reset", (req, res) => {', '  const { fileId } = req.body;', '  const file = files.get(fileId);', '  if (file.owner !== res.locals.user_id && !hasUserAccess(file, "user_access")) return res.sendStatus(403);', '  files.reset(fileId);', '  res.send("ok");', '});',
    'app.get("/mine", (req, res) => res.send(files.list(res.locals.user_id)));',
    'export { app };', '',
  ].join('\n'));
  await write('src/session.js', [
    'export function getSession(token) {', '  return db.first("SELECT * FROM sessions WHERE token = ?", [token]);', '}',
    'export function validateSession(req, res) {', '  const session = getSession(req.headers["x-token"]);', '  if (!session) { res.sendStatus(401); return null; }', '  return session;', '}',
    'export function validateSessionMiddleware(req, res, next) {', '  if (validateSession(req, res)) next();', '}',
    'export function loginFinalize(name) {', '  return db.first("SELECT id FROM users WHERE user_name = ? AND enabled = 1", [name]);', '}', '',
  ].join('\n'));
  const files = ['src/files.js', 'src/session.js'];
  const found = await runRules(root, files);
  const of = rule => found.filter(finding => finding.rule === rule);
  const owner = of('missing-ownership-check');
  assert.equal(owner.length, 1, 'one finding per router');
  assert.match(owner[0].title, /2 routes in src\/files\.js act on a `fileId`/);
  assert.match(owner[0].detail, /`POST \/rename`, `GET \/download`.*`POST \/delete` does check the owner/);
  assert.match(owner[0].ask, /owner only/);
  assert.deepEqual(of('shared-access-destroys').map(finding => finding.symbol), ['POST /reset']);
  const session = of('session-ignores-user-flag');
  assert.equal(session.length, 1);
  assert.match(session[0].title, /`loginFinalize` checks `enabled`, but `validateSession` never does/);
  // The checklist: every route, what guards it, and its review state.
  const routes = await inventoryFor(root, files);
  assert.deepEqual(routes.map(route => route.route), ['POST /rename', 'GET /download', 'POST /delete', 'POST /reset', 'GET /mine']);
  const remove = routes.find(route => route.route === 'POST /delete');
  assert.deepEqual({ login: remove.login, ids: remove.ids, ownerCheck: remove.ownerCheck, action: remove.action }, { login: 'router', ids: ['fileId'], ownerCheck: true, action: 'destroy' });
  await assert.rejects(markReviewed(root, ['POST /nope'], routes), /No route/);
  assert.deepEqual(await markReviewed(root, ['POST /rename', 'src/files.js GET /download'], routes), { marked: ['src/files.js POST /rename', 'src/files.js GET /download'], remaining: 3 });
  let scan = await scanArea(root, 'all');
  assert.equal(scan.routes.filter(route => route.reviewed).length, 2);
  // A review lapses when the route's code changes.
  await write('src/files.js', (await readFile(path.join(root, 'src/files.js'), 'utf8')).replace('files.rename(fileId, name);', 'files.rename(fileId, name.trim());'));
  scan = await scanArea(root, 'all');
  assert.deepEqual(scan.routes.filter(route => route.reviewed).map(route => route.route), ['GET /download']);
  // Findings that ask for intent are the user's call; others need the line that makes them safe.
  const ownership = scan.active.find(finding => finding.rule === 'missing-ownership-check');
  await assert.rejects(dismissFinding(root, ownership.id, 'files are shared by design', 'src/files.js:5'), /the user's call: ask them/);
  const { finding } = await recordFinding(root, { category: 'logic', severity: 'low', file: 'src/files.js', line: 7, title: 'rename trims nothing' });
  await assert.rejects(dismissFinding(root, finding.id, 'it trims'), /needs cite/);
  await assert.rejects(dismissFinding(root, finding.id, 'it trims', 'src/files.js:999'), /has \d+ lines/);
  const dismissed = await dismissFinding(root, finding.id, 'it trims', 'src/files.js:7');
  assert.match(dismissed.dismissal.cite.code, /name\.trim\(\)/);
});

test('audit plan: review slices with a model each, then proving, then searching for repeats', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-audit-plan-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (file, content) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content); };
  await write('package.json', '{"type":"module"}\n');
  const { GW_CONFIG_PATH } = await import('../dist/config/index.js');
  await write(GW_CONFIG_PATH, JSON.stringify({ audit: { models: { review: 'claude-sonnet-5-5' }, parallel: 2 } }));
  for (const name of ['orders', 'users', 'notes']) {
    await write(`src/${name}.js`, ['import express from "express";', 'const app = express();', `app.get("/${name}/:id", (req, res) => res.send(db.get(req.params.id)));`, `app.post("/${name}/:id/delete", (req, res) => { db.remove(req.params.id); res.send("ok"); });`, 'export { app };', ''].join('\n'));
  }
  const body = Array.from({ length: 20 }, (_, index) => `  total += price * quantity * ${index}; // refund discount balance`).join('\n');
  await write('src/billing/payments.js', `export function charge(price, quantity) {\n  let total = 0;\n${body}\n  return total;\n}\n`);
  await write('src/util/strings.js', `export function pad(text) {\n${Array.from({ length: 20 }, () => '  text = " " + text;').join('\n')}\n  return text;\n}\n`);
  const { planAudit, auditScope } = await import('../dist/audit/index.js');
  const scope = await auditScope(root, 'all');
  const review = await planAudit(root, scope, 'review');
  assert.equal(review.tasks.length, 2, 'no more slices than audit.parallel');
  assert.deepEqual(review.models, { review: 'claude-sonnet-5-5', verify: 'opus', search: 'haiku' });
  assert.ok(review.tasks.every(task => task.role === 'review' && task.model === 'claude-sonnet-5-5'));
  const prompts = review.tasks.map(task => task.prompt).join('\n');
  for (const name of ['orders', 'users', 'notes']) assert.match(prompts, new RegExp(`src/${name}\\.js POST /${name}/:id/delete`));
  assert.match(prompts, /- src\/billing\/payments\.js/, 'risky non-route files are reviewed too');
  assert.doesNotMatch(prompts, /strings\.js/, 'files with nothing risky are left out');
  assert.match(prompts, /do not ask the user/);
  assert.match(review.how, /Agent call per task.*model = the task's model, run_in_background false, prompt = the task's prompt exactly as given/);
  assert.match(prompts, /mcp__graphward__audit/, 'the subagent is told which tool records');
  const cli = prompts.match(/(node "[^"]+cli\/index\.js") audit record/);
  assert.ok(cli, 'and the shell command for agents without it');
  assert.match(review.how, /without subagents.*yourself/);
  // A subagent with only a shell records through the CLI the prompt names.
  const { execFileSync } = await import('node:child_process');
  const script = JSON.parse(cli[1].slice('node '.length));
  const viaCli = (...args) => JSON.parse(execFileSync(process.execPath, [script, 'audit', ...args], { cwd: root, encoding: 'utf8' }));
  const viaShell = viaCli('record', JSON.stringify({ category: 'security', severity: 'medium', file: 'src/orders.js', line: 4, title: 'delete takes any id' }));
  assert.equal(viaShell.finding.source, 'model');
  assert.deepEqual(viaCli('reviewed', 'src/orders.js GET /orders/:id').marked, ['src/orders.js GET /orders/:id']);
  // Verify: findings without a pending question, strongest model.
  const { finding } = await recordFinding(root, { category: 'business', severity: 'high', file: 'src/billing/payments.js', line: 4, title: 'refund multiplies by the line index' });
  await recordFinding(root, { category: 'business', severity: 'low', file: 'src/billing/payments.js', line: 5, title: 'maybe intended', ask: 'Is this on purpose?' });
  const verify = await planAudit(root, scope, 'verify');
  assert.equal(verify.tasks.length, 1);
  assert.equal(verify.tasks[0].model, 'opus');
  assert.match(verify.tasks[0].prompt, new RegExp(viaShell.finding.id));
  assert.match(verify.tasks[0].prompt, new RegExp(`${finding.id} high business src/billing/payments\\.js:4`));
  assert.doesNotMatch(verify.tasks[0].prompt, /maybe intended/, 'a finding waiting for the user is not proven yet');
  assert.equal((await planAudit(root, scope, 'search')).tasks.length, 0);
  // Search: once proven, the cheapest model looks for the same bug elsewhere.
  await write('test/charge.test.js', 'import test from "node:test";\nimport assert from "node:assert";\ntest("refund", () => assert.equal(1, 2));\n');
  assert.equal((await proveFinding(root, finding.id, 'test/charge.test.js')).result, 'failed');
  const search = await planAudit(root, scope, 'search');
  assert.deepEqual(search.tasks.map(task => [task.id, task.model]), [[`search-${finding.id}`, 'haiku']]);
  assert.match(search.tasks[0].prompt, /Do not record findings/);
  assert.ok(!(await planAudit(root, scope, 'verify')).tasks.some(task => task.prompt.includes(`${finding.id} `)), 'proven findings are not proven again');
});

test('audit leads: rule findings are handed to the slice that owns the file, grouped in the note, never sent to proof unchecked', async t => {
  const { root } = await project(t);
  const { planAudit, auditScope, auditNote } = await import('../dist/audit/index.js');
  const scan = await scanArea(root, 'all');
  const lead = scan.active.find(finding => finding.source === 'rule' && finding.file === 'src/notes/routes.js');
  assert.ok(lead);
  const note = auditNote(scan);
  assert.match(note, /Rule leads: \d+ pattern matches, often false alarms/);
  assert.match(note, /Steps \(do not check the leads yourself first[\s\S]*1\. `audit` plan[\s\S]*2\. Ask[\s\S]*phase: "verify"[\s\S]*before the next round and before reporting/);
  assert.doesNotMatch(note.slice(0, note.indexOf('Steps')), /ask them in ONE AskUserQuestion call with these options, then/, 'lead questions wait for the first review round');
  const review = await planAudit(root, await auditScope(root, 'all'), 'review');
  const owners = review.tasks.filter(task => task.prompt.includes(lead.id));
  assert.equal(owners.length, 1, 'each lead goes to exactly one slice');
  assert.match(owners[0].prompt, /Rule leads in your files[\s\S]*do not copy them as findings/);
  const verify = await planAudit(root, await auditScope(root, 'all'), 'verify');
  assert.ok(!verify.tasks.some(task => task.prompt.includes(lead.id)), 'an unchecked rule lead is not proven');
});

test('audit plan rounds: riskiest routes first, files remembered, sized to the budget', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-audit-rounds-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (file, content) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content); };
  await write('package.json', '{"type":"module"}\n');
  const { GW_CONFIG_PATH } = await import('../dist/config/index.js');
  await write(GW_CONFIG_PATH, JSON.stringify({ audit: { parallel: 2 } }));
  for (let index = 0; index < 15; index += 1) {
    await write(`src/r${index}.js`, ['import express from "express";', 'const app = express();', `app.get("/page${index}", (req, res) => res.send("hi"));`, `app.post("/items${index}/:id/delete", (req, res) => { db.remove(req.params.id); res.send("ok"); });`, 'export { app };', ''].join('\n'));
  }
  const body = Array.from({ length: 20 }, (_, index) => `  total += price * ${index}; // refund discount balance`).join('\n');
  await write('src/billing/payments.js', `export function charge(price) {\n  let total = 0;\n${body}\n  return total;\n}\n`);
  const { planAudit, auditScope, markReviewed, inventoryFor } = await import('../dist/audit/index.js');
  const scope = await auditScope(root, 'all');
  const first = await planAudit(root, scope, 'review');
  assert.equal(first.tasks.length, 2);
  assert.deepEqual(first.round, { routes: 24, files: 1, remainingRoutes: 6, remainingFiles: 0 }, '12 routes per task; the rest wait');
  const prompts = first.tasks.map(task => task.prompt).join('\n');
  for (let index = 0; index < 15; index += 1) assert.match(prompts, new RegExp(`POST /items${index}/:id/delete`), 'deletes taking ids come first');
  assert.match(first.next, /phase: "verify"\} to prove this round's findings before reviewing more[\s\S]*6 route\(s\)/);
  assert.match(prompts, /mark them with `audit` action reviewed, routes: the file paths above/);
  // Mark this round reviewed (routes and the risky file): the next round holds only what is left.
  const routes = await inventoryFor(root, scope.files);
  const keys = [...prompts.matchAll(/^- (src\/r\d+\.js (?:GET|POST) \S+) \(line/gm)].map(match => match[1]);
  await markReviewed(root, [...keys, 'src/billing/payments.js'], routes);
  await assert.rejects(markReviewed(root, ['src/missing.js'], routes), /No route or file/);
  const second = await planAudit(root, scope, 'review');
  assert.deepEqual(second.round, { routes: 6, files: 0, remainingRoutes: 0, remainingFiles: 0 });
  assert.doesNotMatch(second.tasks.map(task => task.prompt).join('\n'), /payments\.js/, 'a reviewed file is not handed out again');
  await write('src/billing/payments.js', 'export const changed = true;\n' + (await import('node:fs')).readFileSync(path.join(root, 'src/billing/payments.js'), 'utf8'));
  assert.match((await planAudit(root, scope, 'review')).tasks.map(task => task.prompt).join('\n'), /payments\.js/, 'a changed file is reviewed again');
  // Budget: half is kept for proof; too little for one task means report now.
  assert.equal((await planAudit(root, scope, 'review', 1)).tasks.length, 1);
  const broke = await planAudit(root, scope, 'review', 0.5);
  assert.equal(broke.tasks.length, 0);
  assert.match(broke.next, /too small for another task\. Report now/);
  assert.equal(broke.budget, 0.5);
});

test('prove: only a test that runs and fails on its check proves a finding', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-audit-prove-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (file, content) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content); };
  await write('package.json', '{"type":"module"}\n');
  await write('src/cap.js', 'export const cap = n => n;\n');
  const { finding } = await recordFinding(root, { category: 'logic', severity: 'medium', file: 'src/cap.js', line: 1, title: 'cap does not cap' });
  // Crashes before the test: a missing package, a missing command, a runner that will not start.
  await write('test/missing.test.js', 'import "not-installed-anywhere";\nimport test from "node:test";\ntest("cap", () => {});\n');
  let proof = await proveFinding(root, finding.id, 'test/missing.test.js');
  assert.equal(proof.result, 'broken');
  assert.match(proof.outcome, /did not run: a module could not be loaded[\s\S]*not proven/);
  assert.equal(proof.finding.status, 'open');
  assert.equal(proof.finding.proof.failedAt, undefined);
  proof = await proveFinding(root, finding.id, 'test/missing.test.js', 'definitely-not-a-test-runner test/missing.test.js');
  assert.equal(proof.result, 'broken');
  await write('test/bare.test.js', 'process.exit(1);\n');
  assert.equal((await proveFinding(root, finding.id, 'test/bare.test.js', 'node test/bare.test.js')).result, 'broken', 'an exit code alone is not a failing check');
  // The real thing: the test runs and its assertion fails, then passes after the fix.
  await write('test/cap.test.js', 'import test from "node:test";\nimport assert from "node:assert";\nimport { cap } from "../src/cap.js";\ntest("cap", () => assert.equal(cap(500), 100));\n');
  proof = await proveFinding(root, finding.id, 'test/cap.test.js');
  assert.equal(proof.result, 'failed');
  assert.equal(proof.finding.status, 'confirmed');
  await write('src/cap.js', 'export const cap = n => Math.min(n, 100);\n');
  proof = await proveFinding(root, finding.id, 'test/cap.test.js');
  assert.equal(proof.finding.status, 'fixed');
  // Other runners' output, as seen on real projects.
  const { classifyTestRun } = await import('../dist/audit/index.js');
  const cases = [
    [1, ' Startup Error \nError: No projects matched the filter "server".', 'broken'],
    [1, 'FAIL server/x.test.ts\n  ● Test suite failed to run\n    Cannot find module "pg"', 'broken'],
    [1, 'Error: connect ECONNREFUSED 127.0.0.1:5432', 'broken'],
    [1, ' FAIL  server/x.test.ts > caps\nAssertionError: expected 500 to be 100\n Tests  1 failed (1)', 'failed'],
    [1, 'Tests:       1 failed, 3 passed, 4 total', 'failed'],
    [1, '1 failed, 2 passed in 0.12s', 'failed'],
    [1, 'Error: something went wrong', 'broken'],
    [0, ' Tests  3 passed (3)', 'passed'],
  ];
  for (const [status, output, expected] of cases) assert.equal(classifyTestRun({ status, output }).result, expected, output);
  assert.equal(classifyTestRun({ status: null, signal: 'SIGTERM', output: '' }).result, 'broken', 'a timeout proves nothing');
});

test('findings log: parallel writers do not drop each other\'s findings or reviewed marks', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-audit-lock-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (file, content) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content); };
  await write('package.json', '{"type":"module"}\n');
  for (let index = 0; index < 12; index += 1) await write(`src/f${index}.js`, `export const value${index} = ${index};\n`);
  // Separate processes, like subagents each running the CLI.
  const { execFile } = await import('node:child_process');
  const cli = path.join(process.cwd(), 'dist/cli/index.js');
  const run = (...args) => new Promise((resolve, reject) => execFile(process.execPath, [cli, 'audit', ...args], { cwd: root }, (error, stdout, stderr) => error ? reject(new Error(`${stderr}${stdout}` || error.message)) : resolve(stdout)));
  await Promise.all(Array.from({ length: 12 }, (_, index) => index % 2
    ? run('record', JSON.stringify({ category: 'logic', severity: 'low', file: `src/f${index}.js`, line: 1, title: `finding ${index}` }))
    : run('reviewed', `src/f${index}.js`)));
  const store = JSON.parse(await readFile(path.join(root, '.graphward/findings/findings.json'), 'utf8'));
  assert.equal(store.findings.length, 6, 'every recorded finding is kept');
  assert.equal(new Set(store.findings.map(finding => finding.id)).size, 6, 'ids are not handed out twice');
  assert.equal(Object.keys(store.reviewedFiles).length, 6, 'every reviewed mark is kept');
  const { readdirSync, existsSync } = await import('node:fs');
  assert.ok(!existsSync(path.join(root, '.graphward/findings/.lock')), 'the lock is released');
  assert.deepEqual(readdirSync(path.join(root, '.graphward/findings')).filter(file => file.endsWith('.tmp')), [], 'no temporary files are left');
});

test('noise cuts: dev scripts, server config in HTML, and membership removals', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-audit-noise-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (file, content) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content); };
  await write('package.json', '{"type":"module"}\n');
  await write('scripts/release.js', 'import { execSync } from "child_process";\nexport function tag(v) { execSync(`git tag ${v}`); }\n');
  await write('src/run.js', 'import { execSync } from "child_process";\nexport function tag(v) { execSync(`git tag ${v}`); }\n');
  await write('src/page.js', 'export function page(ctx, env, MAX_ITEMS, title) {\n  return `<script nonce="${ctx.state.cspNonce}" src="${env.CDN_URL}"></script><p>${MAX_ITEMS}</p><h1>${title}</h1>`;\n}\n');
  const files = ['scripts/release.js', 'src/run.js', 'src/page.js'];
  const found = await runRules(root, files);
  assert.deepEqual(found.filter(f => f.rule === 'shell-injection').map(f => f.file), ['src/run.js'], 'release scripts take no request input');
  assert.deepEqual(found.filter(f => f.rule === 'unescaped-html').map(f => f.title), ['`title` is put into HTML without escaping']);
  await write('src/groups.js', ['import express from "express";', 'const app = express();', 'app.use(requireSession);',
    'app.post("/groups.remove_user", (req, res) => { if (!can(req.user, "manageUsers", group) && !hasUserAccess(group, "user_access")) return res.sendStatus(403); group.removeUser(req.body.userId); res.send("ok"); });',
    'app.post("/groups.delete", (req, res) => { if (!hasUserAccess(group, "user_access")) return res.sendStatus(403); group.destroy(); res.send("ok"); });', 'export { app };', ''].join('\n'));
  const routes = await inventoryFor(root, ['src/groups.js']);
  assert.deepEqual(routes.map(route => [route.route, route.action]), [['POST /groups.remove_user', 'change'], ['POST /groups.delete', 'destroy']]);
});
