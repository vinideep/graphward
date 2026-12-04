/**
 * Grounded question sessions: facts come from the code and are never asked, decisions are asked in
 * rounds of up to four with the recommendation first, and a session confirms only at full coverage.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startSession, addQuestions, resolveFromRepo, recordAnswers, skip, nextStep, confirmSession, loadSession, CATEGORIES } from '../dist/spec/session.js';
import { createConsolidatedRegistry } from '../dist/mcp/consolidated.js';

async function project(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-spec-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'lib'), { recursive: true });
  await writeFile(path.join(root, 'lib/upload-security.ts'), 'export const MAX_UPLOADS_PER_HOUR = 5;\nexport const MAX_UPLOADS_PER_DAY = 20;\n');
  return root;
}
const decision = (category, question, options, extra = {}) => ({ category, kind: 'decision', question, options, recommended: 0, ...extra });

test('facts are resolved from the code with checked evidence and never asked', async t => {
  const root = await project(t);
  const { slug } = await startSession(root, 'Add a CSV export endpoint for quote requests');
  await addQuestions(root, slug, [
    { id: 'limit-today', category: 'failure', kind: 'fact', question: 'What rate limit do uploads use today?' },
    decision('interfaces', 'Should the export be public?', ['Signed-in users only', 'Public']),
  ]);
  let step = nextStep(await loadSession(root, slug));
  assert.deepEqual(step.factsToResolve.map(fact => fact.id), ['limit-today']);
  assert.equal(step.ask.length, 0, 'decisions wait until the open facts are answered from the code');
  assert.match(step.instruction, /Never ask the user a fact/);

  await assert.rejects(resolveFromRepo(root, slug, 'limit-today', '5 per hour', []), /needs at least one evidence file/);
  await assert.rejects(resolveFromRepo(root, slug, 'limit-today', '5 per hour', [{ path: 'lib/missing.ts' }]), /not found/);
  await assert.rejects(resolveFromRepo(root, slug, 'limit-today', '5 per hour', [{ path: 'lib/upload-security.ts', line: 99 }]), /outside/);
  await assert.rejects(resolveFromRepo(root, slug, 'limit-today', '5 per hour', [{ path: '../etc/passwd' }]), /project-relative/);
  await resolveFromRepo(root, slug, 'limit-today', '5 per hour, 20 per day', [{ path: 'lib/upload-security.ts', line: 1 }]);
  step = nextStep(await loadSession(root, slug));
  assert.equal(step.factsToResolve.length, 0);
  assert.equal(step.ask.length, 1);
});

test('rounds hold at most four settled-prerequisite decisions, recommendation first', async t => {
  const root = await project(t);
  const { slug } = await startSession(root, 'Add team billing');
  await addQuestions(root, slug, [
    decision('scope', 'Which plans get team billing?', ['All paid plans', 'Enterprise only']),
    decision('actors', 'Who may change the billing owner?', ['Owners only', 'Owners and admins'], { recommended: 1, why: 'Admins already manage seats.' }),
    decision('data', 'Keep invoices per team or per user?', ['Per team', 'Per user']),
    decision('interfaces', 'Expose billing in the public API?', ['No, internal only', 'Yes, versioned']),
    decision('failure', 'What happens when a card fails?', ['Grace period of 7 days', 'Suspend immediately']),
    decision('done', 'Proration on plan change?', ['Prorate daily', 'Next cycle'], { id: 'proration', dependsOn: ['q1'] }),
  ]);
  const step = nextStep(await loadSession(root, slug));
  assert.equal(step.ask.length, 4, 'four per round: the AskUserQuestion limit');
  assert.ok(!step.ask.some(question => question.id === 'proration'), 'waits for its prerequisite');
  const actors = step.ask.find(question => /billing owner/.test(question.question));
  assert.equal(actors.options[0].label, 'Owners and admins (Recommended)', 'the recommended option comes first');
  assert.match(actors.question, /Admins already manage seats/);
  assert.ok(step.ask.every(question => question.header.length <= 12 && question.options.length >= 2 && question.options.length <= 4));
  assert.equal(step.blocked, 2);
});

test('a session confirms only at full coverage; skipping needs a reason; decisions.md is written', async t => {
  const root = await project(t);
  const { slug } = await startSession(root, 'Rename the export command');
  await addQuestions(root, slug, [decision('scope', 'Keep the old name as an alias?', ['Yes, for one release', 'No'])]);
  await assert.rejects(confirmSession(root, slug), /Not ready to confirm/);
  await recordAnswers(root, slug, [{ id: 'q1', answer: 'Yes, for one release' }]);
  await assert.rejects(skip(root, slug, { category: 'data' }, 'not-applicable', ''), /needs a reason/);
  let step = nextStep(await loadSession(root, slug));
  assert.ok(step.coverage.uncovered.includes('data') && !step.readyToConfirm);
  assert.match(step.instruction, /Coverage is incomplete/);
  for (const category of Object.keys(CATEGORIES).filter(id => id !== 'scope')) await skip(root, slug, { category }, 'not-applicable', 'a rename has no such concern');
  step = nextStep(await loadSession(root, slug));
  assert.equal(step.readyToConfirm, true);
  assert.match(step.summary, /Keep the old name as an alias\? → Yes, for one release \[you\]/);
  const confirmed = await confirmSession(root, slug);
  assert.ok(confirmed.confirmedAt);
  await assert.rejects(addQuestions(root, slug, [decision('scope', 'Another?', ['A', 'B'])]), /confirmed/);
  const markdown = await readFile(path.join(root, 'docs/specs', slug, 'decisions.md'), 'utf8');
  assert.match(markdown, /Status: confirmed/);
  assert.match(markdown, /\| Scope and non-goals \| Keep the old name as an alias\? \| Yes, for one release \| user \|/);
});

test('bad input is rejected: options, unknown prerequisites, cycles and categories', async t => {
  const root = await project(t);
  const { slug } = await startSession(root, 'Add audit logging');
  await assert.rejects(addQuestions(root, slug, [decision('scope', 'One option only?', ['A'])]), /2–4 options/);
  await assert.rejects(addQuestions(root, slug, [decision('nonsense', 'Q?', ['A', 'B'])]), /Unknown category/);
  await assert.rejects(addQuestions(root, slug, [decision('scope', 'Q?', ['A', 'B'], { dependsOn: ['nope'] })]), /unknown question/);
  await assert.rejects(addQuestions(root, slug, [decision('scope', 'X?', ['A', 'B'], { id: 'x', dependsOn: ['y'] }), decision('scope', 'Y?', ['A', 'B'], { id: 'y', dependsOn: ['x'] })]), /cycle/);
});

test('the spec_session MCP tool runs a session end to end and attaches code evidence to decisions', async t => {
  const root = await project(t);
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' } }));
  const registry = await createConsolidatedRegistry(root);
  const call = args => registry.execute('spec_session', { root, ...args });
  const started = await call({ action: 'start', request: 'Add an upload limit for quote attachments' });
  assert.ok(started.categories && started.slug);
  const added = await call({ action: 'add', slug: started.slug, questions: [decision('failure', 'Reuse the upload limits per hour and per day?', ['Yes, same limits', 'Stricter limits'])] });
  assert.equal(added.ask.length, 1);
  assert.match(added.ask[0].question, /Found: lib\/upload-security\.ts:\d/, 'the question cites what the code does today');
  const answered = await call({ action: 'answer', slug: started.slug, answers: [{ id: 'q1', answer: 'Yes, same limits' }] });
  assert.equal(answered.round, 1);
  assert.equal(answered.path, `docs/specs/${started.slug}/decisions.md`);
  await assert.rejects(call({ action: 'next' }), /needs the session slug/);
});
