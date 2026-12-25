/**
 * hooks.taskGate = "auto": the user's own request approves its scope once clarifying questions are
 * answered, for any kind and any scope size. The separate "Approve scope" question remains only for
 * sensitive or project-wide scopes and for messages that are not change requests.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runHook } from '../dist/hooks/index.js';
import { resolveSessionTask, proposeTask, promptChangeKind, checkTaskReadiness } from '../dist/aidlc/task-contract.js';
import { triageRequest, triageInstruction } from '../dist/aidlc/triage.js';

async function project(t, hooks = { taskGate: 'auto' }) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-auto-')));
  // Windows deletes no folder while a Git call of the background graph build runs in it.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, '.github'), { recursive: true });
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  for (const name of ['index', 'a', 'b', 'c', 'd', 'e', 'f', 'g']) await writeFile(path.join(root, `src/${name}.ts`), `export const ${name} = 1;\n`);
  await writeFile(path.join(root, '.github/ci.yml'), 'on: push\n');
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks }));
  await writeFile(path.join(root, '.graphward/install-manifest.json'), JSON.stringify({ schemaVersion: 1 }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init'); git('config', 'user.email', 't@t.co'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-m', 'base');
  return root;
}
const prompt = (root, text, session = 's') => runHook('user-prompt-submit', root, { session_id: session, prompt: text, cwd: root }, 'claude-code');
const edit = async (root, file, session = 's') => (await runHook('pre-tool-use', root, { session_id: session, cwd: root, tool_name: 'Edit', tool_input: { file_path: path.join(root, file), old_string: '1', new_string: '2' } }, 'claude-code')).stdout ?? '';
const denied = out => /"permissionDecision"\s*:\s*"deny"/.test(out);
const contract = (over = {}) => ({ kind: 'feature', request: 'Add a flag', intendedUsers: ['dev'], behavior: ['b'], nonGoals: [], acceptanceCriteria: ['c'], scope: ['src/index.ts'], constraints: [], questions: [], ...over });

test('any change request (or a reply like "All 19 docs") is a prompt-derived kind; questions are not', () => {
  assert.ok(promptChangeKind('Add a --fail-on-stale flag to the freshness command'));
  assert.ok(promptChangeKind('improve the hooks'));
  assert.equal(promptChangeKind('Rename the module layout'), 'refactor');
  assert.equal(promptChangeKind('Why is the build failing?'), undefined);
  assert.equal(promptChangeKind('what does gw verify do?'), undefined);
});

test('a feature request confirms its own contract, even with more than six files', async t => {
  const root = await project(t);
  await prompt(root, 'Add a --fail-on-stale flag to the freshness command');
  const scope = ['src/index.ts', 'src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts', 'src/g.ts'];
  const proposal = await proposeTask(root, contract({ scope }), { host: 'claude-code', sessionId: 's' });
  assert.equal(proposal.status, 'confirmed', JSON.stringify(proposal.autoConfirmation));
  assert.equal(proposal.task.confirmation.assurance, 'prompt-derived');
  assert.equal(proposal.howToConfirm, undefined);
});

test('lazy edit-time scoping applies to an underspecified feature and grows past six files', async t => {
  const root = await project(t);
  await prompt(root, 'Add a --fail-on-stale flag to the freshness command');
  for (const file of ['src/index.ts', 'src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts', 'src/g.ts']) assert.equal(denied(await edit(root, file)), false, file);
  const task = await resolveSessionTask(root, 'claude-code', 's');
  assert.equal(task.contract.scope.length, 8);
  assert.equal(task.contract.kind, 'feature');
});

test('sensitive files still need explicit approval', async t => {
  const root = await project(t);
  await prompt(root, 'Add a --fail-on-stale flag to the freshness command');
  const out = await edit(root, '.github/ci.yml');
  assert.ok(denied(out));
  assert.match(out, /sensitive/);
  const proposal = await proposeTask(root, contract({ scope: ['.github/ci.yml'] }), { host: 'claude-code', sessionId: 's' });
  assert.equal(proposal.status, 'confirmation-required');
});

test('unanswered questions still block; answering them confirms without an approval question', async t => {
  const root = await project(t);
  await prompt(root, 'improve the hooks');
  const question = { id: 'q1', question: 'Which part?', options: ['a', 'b'] };
  const open = await proposeTask(root, contract({ questions: [question] }), { taskId: 't1', host: 'claude-code', sessionId: 's' });
  assert.equal(open.status, 'confirmation-required');
  assert.match(open.autoConfirmation.reasons.join(';'), /unanswered/);
  const answered = await proposeTask(root, contract({ questions: [{ ...question, answer: 'a' }] }), { taskId: 't1', host: 'claude-code', sessionId: 's' });
  assert.equal(answered.status, 'confirmed');
  const readiness = await checkTaskReadiness(root, { taskId: 't1', host: 'claude-code', sessionId: 's' });
  assert.ok(!readiness.blockers.some(b => /recorded user confirmation/.test(b)), readiness.blockers.join(' '));
});

test('a question is never treated as approval', async t => {
  const root = await project(t);
  await prompt(root, 'What does the freshness command do?');
  const proposal = await proposeTask(root, contract(), { host: 'claude-code', sessionId: 's' });
  assert.equal(proposal.status, 'confirmation-required');
  assert.match(proposal.autoConfirmation.reasons.join(';'), /not a change request/);
});

test('triage under auto has no confirm lane, and the direct instruction asks for no approval', () => {
  const triage = triageRequest('Add authentication to the admin endpoints in src/api.ts', [], { autoApproveConcrete: true, autoApproveAll: true });
  assert.equal(triage.lane, 'direct');
  const text = triageInstruction(triage, { host: 'claude-code', sessionId: 's' });
  assert.match(text, /no proposal or approval question needed/);
  assert.doesNotMatch(text, /within 6/);
  assert.equal(triageRequest('Add authentication to the admin endpoints in src/api.ts', [], { autoApproveConcrete: true }).lane, 'confirm');
  assert.equal(triageRequest('make it better', [], { autoApproveAll: true }).lane, 'clarify');
});

test('confirm and auto-low-risk keep their limits', async t => {
  const root = await project(t, { taskGate: 'auto-low-risk' });
  await prompt(root, 'Add a --fail-on-stale flag to the freshness command');
  assert.ok(denied(await edit(root, 'src/index.ts')));
  const strict = await project(t, { taskGate: 'confirm' });
  await prompt(strict, 'Please fix the bug in src/index.ts');
  assert.ok(denied(await edit(strict, 'src/index.ts')));
});
