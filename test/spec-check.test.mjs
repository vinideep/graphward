/**
 * Phases 2–4 of the spec plan: questions found from the code graph, a spec checked like code, and
 * tickets traced from requirement to test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildGraph } from '../dist/graph/index.js';
import { groundRequest, proposedValueClashes, behaviourQuestions, contractQuestions } from '../dist/spec/grounding.js';
import { checkSpec } from '../dist/spec/check.js';
import { writeTickets } from '../dist/spec/tickets.js';
import { createConsolidatedRegistry } from '../dist/mcp/consolidated.js';
import { startSession, addQuestions, recordAnswers, skip, confirmSession, CATEGORIES } from '../dist/spec/session.js';

async function project(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-spec-check-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, 'test'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{"name":"t","type":"module"}');
  await writeFile(path.join(root, 'src/store.ts'), 'export function saveOrder(o: { id: string }) { return o; }\nexport function render(o: unknown) { return String(o); }\n');
  await writeFile(path.join(root, 'src/api.ts'), 'import { saveOrder } from "./store.js";\nexport function handle() { return saveOrder({ id: "1" }); }\n');
  await writeFile(path.join(root, 'src/ui.ts'), 'export function render(o: unknown) { return `<p>${o}</p>`; }\n');
  await writeFile(path.join(root, 'test/api.test.mjs'), 'import { handle } from "../src/api.js";\n');
  await buildGraph(root);
  return root;
}

/** A confirmed session with one user decision (no hook log here, so answers are unverified). */
async function confirmed(root) {
  const { slug } = await startSession(root, 'Let orders be exported as CSV');
  await addQuestions(root, slug, [{ id: 'q1', category: 'interfaces', kind: 'decision', question: 'Which format?', options: ['CSV with a header row', 'JSON lines'], recommended: 0 }]);
  await recordAnswers(root, slug, [{ id: 'q1', answer: 'CSV with a header row' }]);
  await skip(root, slug, { categories: Object.keys(CATEGORIES).filter(id => id !== 'interfaces') }, 'not-applicable', 'small export');
  await confirmSession(root, slug);
  return slug;
}

test('grounding: blast radius, untested code and a term that names two things, all with evidence', async t => {
  const root = await project(t);
  const grounding = await groundRequest(root, 'Change how render works for orders', ['src/store.ts', 'src/ui.ts', 'test/api.test.mjs']);
  assert.deepEqual(grounding.files.map(file => file.path), ['src/store.ts', 'src/ui.ts'], 'tests are not candidates');
  assert.deepEqual(grounding.files[0], { path: 'src/store.ts', importers: ['src/api.ts'], tests: ['test/api.test.mjs'] });
  assert.match(grounding.facts[0].answer, /Imported by src\/api\.ts: they keep today's behaviour.*; covered by test\/api\.test\.mjs/);
  const questions = grounding.suggested.map(question => question.question);
  // Whether callers may see a change and whether to add tests are stated, not asked.
  assert.ok(!questions.some(question => /see a change|add tests/.test(question)), questions.join('\n'));
  assert.match(grounding.facts[1].answer, /no test covers it, so add tests with the change/);
  const term = grounding.suggested.find(question => question.category === 'terminology');
  assert.ok(term, 'render is exported from two files');
  assert.match(term.question, /"render" names 2 different things/);
  assert.ok(term.options.some(option => option.includes('src/ui.ts')) && term.options.some(option => option.includes('src/store.ts')));
  for (const question of grounding.suggested) assert.ok(question.options.length >= 2 && question.options.length <= 4);
});

test('check: a spec fails on untestable, vague, unsettled or uncited requirements and on missed decisions', async t => {
  const root = await project(t);
  const slug = await confirmed(root);
  const dir = path.join(root, 'docs/specs', slug);
  assert.match((await checkSpec(root, slug)).errors[0], /No spec at/);
  await writeFile(path.join(dir, 'spec.md'), [
    '# Export orders', '', '## Acceptance criteria',
    '- REQ-001: Exports should be fast.',
    '- REQ-002: WHEN the user exports, the system SHALL respond quickly.',
    '- REQ-002: The system SHALL write `src/export.ts` output. TBD which columns.',
    '- REQ-003: WHEN saving, the system SHALL call saveOrder (src/store.ts:99).',
  ].join('\n'));
  const bad = await checkSpec(root, slug);
  assert.equal(bad.ok, false);
  const errors = bad.errors.join('\n');
  assert.match(errors, /REQ-001 \(line 4\): not a testable statement/);
  assert.match(errors, /REQ-002 \(line 5\): "quickly" has no measure/);
  assert.match(errors, /REQ-002 \(line 6\): duplicate id/);
  assert.match(errors, /line 6: unsettled/);
  assert.match(errors, /src\/store\.ts:99 is outside the file/);
  assert.match(errors, /Decision q1 .* is not reflected/);
  assert.match(bad.warnings.join('\n'), /`src\/export\.ts` does not exist yet/);

  await writeFile(path.join(dir, 'spec.md'), [
    '# Export orders', '', '## Acceptance criteria',
    '- REQ-001: WHEN the user runs the export, the system SHALL write a CSV with a header row.',
    '- REQ-002: IF there are no orders, THEN the system SHALL write only the header row and exit 0.',
    '- REQ-003: The system SHALL save each order through saveOrder (src/store.ts:1) within 200 ms.',
    '', '## Out of scope', '', 'JSON output. src/api.ts keeps calling saveOrder unchanged.', '', '## Test seams', '', 'test/api.test.mjs',
  ].join('\n'));
  const good = await checkSpec(root, slug);
  assert.deepEqual(good.errors, []);
  assert.equal(good.ok, true);
  assert.deepEqual(good.requirements.map(requirement => requirement.id), ['REQ-001', 'REQ-002', 'REQ-003']);
});

test('check flags code that imports a cited file but is not mentioned', async t => {
  const root = await project(t);
  const slug = await confirmed(root);
  await writeFile(path.join(root, 'docs/specs', slug, 'spec.md'), '## Acceptance criteria\n- REQ-001: WHEN exporting, the system SHALL write a CSV with a header row via `src/store.ts`.\n## Out of scope\nNothing.\n## Test seams\nNew test.\n');
  const report = await checkSpec(root, slug);
  assert.match(report.warnings.join('\n'), /src\/store\.ts is imported by src\/api\.ts, which the spec does not mention/);
});

test('tickets: requirement ids are checked, graph files/tests/complexity are added, and the trace is complete', async t => {
  const root = await project(t);
  const slug = await confirmed(root);
  await writeFile(path.join(root, 'docs/specs', slug, 'spec.md'), '## Acceptance criteria\n- REQ-001: WHEN exporting, the system SHALL write a CSV with a header row.\n- REQ-002: IF there are no orders, THEN the system SHALL write only the header row.\n');
  await assert.rejects(writeTickets(root, slug, [{ title: 'Export', requirements: ['REQ-009'] }]), /does not define/);
  await assert.rejects(writeTickets(root, slug, [{ title: 'Export' }]), /covers no requirement/);
  await assert.rejects(writeTickets(root, slug, [{ id: 'A', title: 'a', requirements: ['REQ-001'], blockedBy: ['B'] }, { id: 'B', title: 'b', requirements: ['REQ-002'], blockedBy: ['A'] }]), /cycle/);
  const { tickets, warnings } = await writeTickets(root, slug, [
    { id: 'T2', title: 'Empty export', requirements: ['REQ-002'], blockedBy: ['T1'], files: ['src/store.ts'] },
    { id: 'T1', title: 'CSV export', requirements: ['REQ-001'], files: ['src/store.ts'] },
    { id: 'T0', title: 'Extract the row formatter', kind: 'refactor', files: ['src/ui.ts'] },
  ]);
  assert.deepEqual(tickets.map(ticket => ticket.id), ['T0', 'T1', 'T2'], 'refactors first, then blockers before what they block');
  const t1 = tickets.find(ticket => ticket.id === 'T1');
  assert.deepEqual(t1.tests, ['test/api.test.mjs']);
  assert.equal(t1.parallelSafe, false, 'T2 is blocked by it and shares its file');
  assert.equal(tickets.find(ticket => ticket.id === 'T0').parallelSafe, true);
  assert.ok(t1.complexity >= 1 && t1.complexity <= 10);
  assert.deepEqual(warnings, []);
  const markdown = await readFile(path.join(root, 'docs/specs', slug, 'tickets.md'), 'utf8');
  assert.match(markdown, /\| REQ-001 \| T1 \| `test\/api\.test\.mjs` \|/);
  const report = await checkSpec(root, slug);
  assert.deepEqual(report.trace.map(row => [row.requirement, row.tickets]), [['REQ-001', ['T1']], ['REQ-002', ['T2']]]);
});

test('the spec_session tool grounds a request, checks the spec and writes tickets', async t => {
  const root = await project(t);
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' } }));
  const registry = await createConsolidatedRegistry(root);
  const call = args => registry.execute('spec_session', { root, ...args });
  const started = await call({ action: 'start', request: 'Change saveOrder so orders can be exported' });
  assert.ok(started.grounding, 'a fresh session comes with graph grounding');
  assert.ok(started.grounding.files.some(file => file.path === 'src/store.ts'), JSON.stringify(started.grounding.files));
  assert.match(started.grounding.use, /do not ask them/);
  const again = await call({ action: 'ground', slug: started.slug, query: 'render the order list' });
  assert.ok(again.grounding.suggested.some(question => question.category === 'terminology'));
  const slug = await confirmed(root);
  await writeFile(path.join(root, 'docs/specs', slug, 'spec.md'), '## Acceptance criteria\n- REQ-001: WHEN exporting, the system SHALL write a CSV with a header row.\n## Out of scope\nNothing.\n## Test seams\ntest/api.test.mjs\n');
  const checked = await call({ action: 'check', slug });
  assert.equal(checked.ok, true, JSON.stringify(checked.errors));
  const ticketed = await call({ action: 'tickets', slug, tickets: [{ title: 'Export orders as CSV through saveOrder', requirements: ['REQ-001'] }] });
  assert.equal(ticketed.tickets.length, 1);
  assert.ok(ticketed.tickets[0].files.length > 0, 'files found by retrieval when not given');
  assert.deepEqual((await call({ action: 'check', slug })).trace.map(row => row.tickets), [['T1']]);
});

test('grounding: a new command raises its output, bad-input, ID-reuse and partial-failure contracts', async t => {
  const root = await project(t);
  await writeFile(path.join(root, 'src/cli.ts'), 'export function main(argv: string[]) {\n  if (argv.includes("--json")) return JSON.stringify({});\n  process.exitCode = 2;\n}\n');
  const grounding = await groundRequest(root, 'Add a `tool orders remove` command to delete orders', ['src/cli.ts', 'src/store.ts']);
  const byCategory = category => grounding.suggested.filter(question => question.category === category).map(question => question.question).join('\n');
  assert.match(byCategory('interfaces'), /--json return/);
  assert.match(byCategory('failure'), /bad input/);
  assert.match(byCategory('failure'), /what happens to the others/);
  assert.match(byCategory('data'), /may its ID be given to a new item/);
  const output = grounding.suggested.find(question => /--json return/.test(question.question));
  assert.deepEqual(output.evidence[0], { path: 'src/cli.ts', line: 2, note: 'if (argv.includes("--json")) return JSON.stringify({});' }, 'the existing --json convention is cited');
  assert.equal((await groundRequest(root, 'Speed up saveOrder', ['src/store.ts'])).suggested.filter(question => question.category === 'data').length, 0, 'no contract questions without a new surface');
});

test('grounding: a proposed exit code or flag the code already uses is raised with evidence', async t => {
  const root = await project(t);
  await writeFile(path.join(root, 'src/cli.ts'), 'export function main(argv: string[]) {\n  if (argv.includes("--force")) return;\n  // usage error\n  process.exitCode = 2;\n}\n');
  const request = 'Verify fails with exit code 1 today. Return exit code 2 if nothing could be verified, and add a --force flag.';
  const clashes = await proposedValueClashes(root, request, ['src/cli.ts']);
  assert.match(clashes[0].question, /proposes exit code 2, but the code already exits with 2 \(src\/cli\.ts:4: \/\/ usage error process\.exitCode = 2;\)/);
  assert.match(clashes[1].question, /names --force, which the code already reads \(src\/cli\.ts:2\)/);
  // Exit 1 means failure everywhere; an unused code, and prose numbers, raise nothing.
  assert.deepEqual(await proposedValueClashes(root, 'Exit with code 1 on failure and exit 8 when nothing ran. It returns 2 results.', ['src/cli.ts']), []);
});

test('grounding: messages, settings and edits ask what the code already does (behaviourQuestions)', async t => {
  const root = await project(t);
  await writeFile(path.join(root, 'src/config.ts'), 'export function load(v: string) {\n  if (!["a", "b"].includes(v)) throw new Error(`format must be one of a, b`);\n  process.stderr.write(`Warning: ${v} is deprecated\\n`);\n}\n');
  await writeFile(path.join(root, 'src/list.ts'), 'export const json = (argv: string[]) => argv.includes("--json");\n');
  await writeFile(path.join(root, 'src/show.ts'), 'export const json = (argv: string[]) => argv.includes("--json");\n');
  await writeFile(path.join(root, 'src/order.ts'), 'export interface Order {\n  id: string;\n  title: string;\n  status: string;\n}\n');
  const files = ['src/config.ts', 'src/list.ts', 'src/show.ts', 'src/order.ts'];

  const [say, where] = await behaviourQuestions(root, 'Warn me when the config file has the same key twice.', ['src/config.ts']);
  assert.equal(say.question, 'What must the warning say, and where does it go?');
  assert.match(say.why, /src\/config\.ts:3: .*Warning: /, 'an existing message is cited');
  assert.match(say.options[0], /file and line number\), on stderr/);
  assert.equal(where.question, 'Which commands should show the warning?');

  const setting = await behaviourQuestions(root, 'Let me set a default output format in the config instead of passing --json every time.', files);
  assert.match(setting[0].question, /value it does not accept/);
  assert.deepEqual(setting[0].evidence[0], { path: 'src/config.ts', line: 2, note: 'export function load(v: string) { if (!["a", "b"].includes(v)) throw new Error(`format must be one of a, b`);' });
  assert.match(setting[1].question, /2 files read --json today/);
  // A setting named only by its place (TKT-036).
  for (const request of ['Add an option in the config file to always open reports in my browser.', 'Make the report width configurable.', 'A config key for the default editor would help.']) {
    assert.match((await behaviourQuestions(root, request, files))[0]?.question ?? '', /value it does not accept/, request);
  }

  const [edit] = await behaviourQuestions(root, 'Let me fix a typo in the title of an order without re-creating it.', files);
  assert.match(edit.why, /An? Order has id, title, status \(src\/order\.ts:1\)/);
  assert.match(edit.options[0], /keeps its id .*; status is reset/);

  assert.deepEqual(await behaviourQuestions(root, 'Speed up saveOrder', files), [], 'no trigger, no question');
});

test('grounding: a request for a different message is asked about that message, not about --json', async t => {
  const root = await project(t);
  await writeFile(path.join(root, 'src/load.ts'), 'export function load(p: string) {\n  throw new Error(`cannot load ${p}`);\n}\n');
  const ask = async request => (await contractQuestions(root, request, ['src/load.ts'], { always: true })).map(item => item.question);
  const message = await contractQuestions(root, 'When the lockfile is missing, `shop install` prints a stack trace. Print one clear line instead.', ['src/load.ts'], { always: true });
  assert.match(message[0].question, /exact text of the new message/);
  assert.match(message[0].why, /src\/load\.ts:2: .*cannot load/, 'an existing message is cited');
  assert.match(message[1].why, /names `shop install`/);
  assert.match(message[2].question, /exit status/);
  assert.ok(message.every(item => !/--json|missing argument/.test(item.question)));
  // The text is given, or a new command is asked for: the usual questions.
  assert.match((await ask('Print "Error: lockfile missing" instead of the stack trace in `shop install`.'))[0], /print on success/);
  assert.match((await ask('Add a `shop list` command.'))[0], /print on success/);
  // Several exit codes, none of them listed.
  assert.match((await ask('Add a `--strict-exit` flag to `shop check` with different exit codes.'))[0], /Which exit code stands for which outcome/);
  assert.doesNotMatch((await ask('Add a `--strict-exit` flag with exit codes: exit 3 for no tests, exit 4 for a timeout.')).join(), /Which exit code/);
});

test('spec_session batches: facts answered while added, answers and skips in one call', async t => {
  const root = await project(t);
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' } }));
  const registry = await createConsolidatedRegistry(root);
  const call = args => registry.execute('spec_session', { root, ...args });
  const started = await call({ action: 'start', request: 'Let orders be exported as CSV', questions: [
    { id: 'f1', category: 'data', kind: 'fact', question: 'Where are orders saved?', answer: 'saveOrder in src/store.ts', evidence: [{ path: 'src/store.ts', line: 1 }] },
    { id: 'q1', category: 'interfaces', kind: 'decision', question: 'Which format?', options: ['CSV with a header row', 'JSON lines'], recommended: 0 },
  ] });
  assert.deepEqual(started.factsToResolve, [], 'the fact was settled as it was added');
  assert.equal(started.ask.length, 1);
  await assert.rejects(call({ action: 'add', slug: started.slug, questions: [{ category: 'data', kind: 'fact', question: 'Is there a cache?', answer: 'no', evidence: [{ path: 'src/missing.ts' }] }] }), /Evidence file not found/);
  const others = Object.keys(CATEGORIES).filter(id => !['interfaces', 'data'].includes(id));
  const after = await call({ action: 'answer', slug: started.slug, answers: [{ id: 'q1', answer: 'CSV with a header row' }], categories: others, reason: 'small export' });
  assert.equal(after.readyToConfirm, true, after.instruction);
});
