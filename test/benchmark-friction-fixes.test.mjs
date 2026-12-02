/**
 * Regressions found by the 2026-11 A/B benchmark (benchmark/ab-2026-11): with full GraphWard,
 * agents that had already diagnosed a fix were stopped by gates that cost extra user prompts
 * or never cleared on a fresh clone.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { prepareTaskContext } from '../dist/context/preparation.js';
import { proposeTask, observeUserPrompt, checkTaskReadiness, confirmationChallenge, promptDerivedIneligibility } from '../dist/aidlc/task-contract.js';
import { isReadOnlyShellCommand, defaultConfigFile } from '../dist/hooks/index.js';
import { compactUnknowns } from '../dist/mcp/compact-report.js';
import { activeCceBackgroundJob, clearCceBackgroundJob, CCE_BACKGROUND_PATH } from '../dist/providers/cce.js';

async function project(t, config) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-friction-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, 'src/index.ts'), 'export const value = 1;\n');
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify(config));
  return root;
}
const fix = (scope = ['src/index.ts'], kind = 'fix') => ({ kind, request: 'Fix value', intendedUsers: ['developers'], behavior: ['value is correct'], nonGoals: [], acceptanceCriteria: ['tests pass'], scope, constraints: [], questions: [] });
const failingRunner = async request => ({ command: request.command, args: request.args ?? [], stdout: '', stderr: 'unavailable', exitCode: 1, timedOut: false });

test('provider gaps under policy auto are coverage notes, not a blocked or decision-requiring preparation', async t => {
  const root = await project(t, { providers: { policy: 'auto' } });
  const receipt = await prepareTaskContext(root, { runner: failingRunner, providerHome: path.join(root, 'home') });
  assert.ok(receipt.unknowns.some(message => /^(graphify|cce): /.test(message)), 'the gap is still reported');
  assert.equal(receipt.status, 'ready');
  assert.equal(receipt.requiresDecision, false);
});

test('requireProviders keeps provider gaps blocking', async t => {
  const root = await project(t, { providers: { policy: 'auto', requireProviders: true } });
  const receipt = await prepareTaskContext(root, { runner: failingRunner, providerHome: path.join(root, 'home') });
  assert.equal(receipt.status, 'blocked');
});

test('a deadline reached during provider refresh does not block when native fallback is active', async t => {
  const root = await project(t, { providers: { policy: 'auto' } });
  const slow = async request => { await new Promise(resolve => setTimeout(resolve, 300)); return failingRunner(request); };
  const receipt = await prepareTaskContext(root, { runner: slow, providerHome: path.join(root, 'home'), timeoutMs: 100 });
  assert.notEqual(receipt.status, 'blocked');
  assert.ok(receipt.unknowns.some(message => message.startsWith('Preparation deadline reached')));
});

test('feature discussion is advised at proposal time and no longer blocks after approval', async t => {
  const root = await project(t, { providers: { policy: 'native' }, hooks: { taskGate: 'confirm' } });
  const proposal = await proposeTask(root, fix(['src'], 'feature'), { taskId: 'feat', host: 'codex', sessionId: 's' });
  assert.ok(proposal.advisories?.some(text => /requirements discussion/.test(text)));
  assert.equal((await observeUserPrompt(root, 'codex', 's', confirmationChallenge(proposal.task))).confirmed, true);
  const readiness = await checkTaskReadiness(root, { taskId: 'feat', stage: 'requirements' });
  assert.equal(readiness.ready, true, readiness.blockers.join('; '));
});

test('auto-low-risk confirms a narrow fix from the observed user prompt without an approval round-trip', async t => {
  const root = await project(t, { providers: { policy: 'native' }, hooks: { taskGate: 'auto-low-risk' } });
  await observeUserPrompt(root, 'claude-code', 'session-1', 'Please fix the value bug in src/index.ts');
  const proposal = await proposeTask(root, fix(), { taskId: 'auto', host: 'claude-code', sessionId: 'session-1' });
  assert.equal(proposal.status, 'confirmed');
  assert.equal(proposal.task.confirmation.assurance, 'prompt-derived');
  assert.equal(proposal.autoConfirmation.confirmed, true);
  const readiness = await checkTaskReadiness(root, { taskId: 'auto', stage: 'requirements', host: 'claude-code', sessionId: 'session-1' });
  assert.equal(readiness.ready, true, readiness.blockers.join('; '));
  // The prompt text lives in gitignored hook state, never in the committed task directory.
  assert.ok(existsSync(path.join(root, '.graphward/.hooks-state/prompts')));
});

test('auto-low-risk still requires approval for features, sensitive or broad scopes, and unobserved sessions', async t => {
  const root = await project(t, { providers: { policy: 'native' }, hooks: { taskGate: 'auto-low-risk' } });
  await observeUserPrompt(root, 'claude-code', 's', 'do it');
  for (const [id, contract] of [['f', fix(['src'], 'feature')], ['r', fix(['src'], 'refactor')], ['wf', fix(['.github/workflows/ci.yml'])], ['all', fix(['**'])], ['wide', fix(['a', 'b', 'c', 'd', 'e', 'f', 'g'])], ['auth', fix(['src/auth/token.ts'])]]) {
    const proposal = await proposeTask(root, contract, { taskId: id, host: 'claude-code', sessionId: 's' });
    assert.equal(proposal.status, 'confirmation-required', id);
    assert.ok(proposal.autoConfirmation.reasons.length, id);
  }
  const unobserved = await proposeTask(root, fix(), { taskId: 'u', host: 'claude-code', sessionId: 'never-seen' });
  assert.equal(unobserved.status, 'confirmation-required');
  assert.deepEqual(promptDerivedIneligibility(fix()), []);
});

test('confirm mode never auto-confirms and does not record prompts', async t => {
  const root = await project(t, { providers: { policy: 'native' }, hooks: { taskGate: 'confirm' } });
  await observeUserPrompt(root, 'claude-code', 's', 'Please fix it');
  const proposal = await proposeTask(root, fix(), { taskId: 'c', host: 'claude-code', sessionId: 's' });
  assert.equal(proposal.status, 'confirmation-required');
  assert.equal(proposal.autoConfirmation, undefined);
  assert.equal(existsSync(path.join(root, '.graphward/.hooks-state/prompts')), false);
});

test('a prompt-derived confirmation stops counting once the project switches back to confirm', async t => {
  const root = await project(t, { providers: { policy: 'native' }, hooks: { taskGate: 'auto-low-risk' } });
  await observeUserPrompt(root, 'claude-code', 's', 'Please fix it');
  await proposeTask(root, fix(), { taskId: 'flip', host: 'claude-code', sessionId: 's' });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { taskGate: 'confirm' } }));
  const readiness = await checkTaskReadiness(root, { taskId: 'flip', stage: 'requirements' });
  assert.equal(readiness.ready, false);
});

test('new installs seed hooks.taskGate = off and lean instructions', () => {
  assert.equal(JSON.parse(defaultConfigFile()).hooks.taskGate, 'off');
  assert.equal(JSON.parse(defaultConfigFile()).instructions, 'lean');
});

test('read-only classifier accepts xargs over read-only commands and agent CLI version probes', () => {
  assert.equal(isReadOnlyShellCommand('find src -name "*.ts" | xargs wc -l | tail -1'), true);
  assert.equal(isReadOnlyShellCommand('git ls-files | xargs -n 20 grep -l foo'), true);
  assert.equal(isReadOnlyShellCommand('claude --version'), true);
  assert.equal(isReadOnlyShellCommand('find . -name x | xargs rm'), false);
  assert.equal(isReadOnlyShellCommand('ls | xargs -p cat'), false);
  assert.equal(isReadOnlyShellCommand('ls | xargs'), false);
  assert.equal(isReadOnlyShellCommand('ls | xargs sh -c "rm -rf x"'), false);
});

test('repetitive unknowns collapse into counted lines with scope-relevant notes first', () => {
  const unknowns = [
    ...Array.from({ length: 200 }, (_, i) => `Import target excluded by project policy at test/t${i}.test.mjs:${i + 1}: dist/x${i}.d.ts (generated)`),
    'cce: CCE index is being built in the background; native scoped retrieval is active until it completes.',
    'Knowledge citation for src/aidlc/gates.ts is stale',
  ];
  const compact = compactUnknowns(unknowns, ['src/aidlc/**']);
  assert.ok(compact.length <= 13);
  assert.match(compact[0], /src\/aidlc\/gates\.ts/);
  assert.ok(compact.some(line => /Import target excluded by project policy ×200/.test(line)));
  assert.ok(JSON.stringify(compact).length < JSON.stringify(unknowns).length / 20);
});

test('background CCE job markers are single-flight and ignore dead processes', async t => {
  const root = await project(t, { providers: { policy: 'auto' } });
  await mkdir(path.dirname(path.join(root, CCE_BACKGROUND_PATH)), { recursive: true });
  await writeFile(path.join(root, CCE_BACKGROUND_PATH), JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: new Date().toISOString(), logPath: 'x' }));
  assert.equal(await activeCceBackgroundJob(root), undefined, 'a dead pid is not a running job');
  await writeFile(path.join(root, CCE_BACKGROUND_PATH), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), logPath: 'x' }));
  assert.equal((await activeCceBackgroundJob(root))?.pid, process.pid);
  await clearCceBackgroundJob(root, process.pid);
  assert.equal(existsSync(path.join(root, CCE_BACKGROUND_PATH)), false);
});

test('hooks resolve the GraphWard project from a subdirectory cwd, not the subdirectory itself', async t => {
  const { resolveHookProjectRoot } = await import('../dist/hooks/index.js');
  const root = await project(t, { providers: { policy: 'native' } });
  await mkdir(path.join(root, 'benchmark/deep'), { recursive: true });
  assert.equal(resolveHookProjectRoot(path.join(root, 'benchmark/deep')), root);
  assert.equal(resolveHookProjectRoot(root), root);
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-outside-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  assert.equal(resolveHookProjectRoot(outside, root), root, 'host project dir is the fallback outside any project');
  assert.equal(resolveHookProjectRoot(outside), outside, 'no GraphWard project anywhere: cwd unchanged');
  const nested = path.join(root, 'packages/app');
  await mkdir(path.join(nested, '.graphward'), { recursive: true });
  await writeFile(path.join(nested, '.graphward/gw.config.json'), '{}');
  assert.equal(resolveHookProjectRoot(path.join(nested, 'src'), root), nested, 'the nearest nested configuration wins when nothing is installed');
  await writeFile(path.join(root, '.graphward/install-manifest.json'), '{}');
  assert.equal(resolveHookProjectRoot(path.join(nested, 'src'), root), root, 'an installed project wins over a leftover nested config');
  assert.equal(resolveHookProjectRoot(path.join(nested, 'src')), root, 'also without the host project directory');
  await writeFile(path.join(nested, '.graphward/install-manifest.json'), '{}');
  assert.equal(resolveHookProjectRoot(path.join(nested, 'src'), root), nested, 'the nearest installed project wins');
});
