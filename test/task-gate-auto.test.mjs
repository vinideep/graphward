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
  t.after(() => rm(root, { recursive: true, force: true }));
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

test('triage under auto has no confirm lane, and the direct instruction asks for no approval', () => {
  const triage = triageRequest('Add authentication to the admin endpoints in src/api.ts', [], { autoApproveConcrete: true, autoApproveAll: true });
  assert.equal(triage.lane, 'direct');
  const text = triageInstruction(triage, { host: 'claude-code', sessionId: 's' });
  assert.match(text, /no proposal or approval question needed/);
  assert.doesNotMatch(text, /within 6/);
  assert.equal(triageRequest('Add authentication to the admin endpoints in src/api.ts', [], { autoApproveConcrete: true }).lane, 'confirm');
  assert.equal(triageRequest('make it better', [], { autoApproveAll: true }).lane, 'clarify');
});
