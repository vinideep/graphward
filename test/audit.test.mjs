/**
 * The audit: model-free rules, the findings log that remembers answers, and proof by test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runRules, scanArea, answerFinding, dismissFinding, recordFinding, proveFinding, listFindings } from '../dist/audit/index.js';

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

const files = () => [...RESOURCES.flatMap(name => [`src/${name}/repo.js`, `src/${name}/service.js`, `src/${name}/routes.js`]), 'src/lib/config.js', 'src/lib/ledger.js', 'src/jobs/billing.js', 'src/billing/discounts.js', 'src/billing/capture.js', 'src/misc/util.js', 'src/lib/loader.js', 'src/lib/fetch.js'];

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
