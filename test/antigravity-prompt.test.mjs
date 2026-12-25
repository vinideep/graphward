/**
 * Antigravity has no prompt-submit hook, but sends the user's prompt as `lastUserInput` with every
 * PreToolUse and Stop event (captured from agy 2026-11-28). The 2026-11-28 benchmark showed Antigravity
 * agents denied on every edit, unable to see propose_task_contract's schema through call_mcp_tool, and
 * spending ~170 steps reading GraphWard's own source to learn it.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runHook, normalizeInput } from '../dist/hooks/index.js';
import { resolveSessionTask, proposeTask, confirmationChallenge, checkTaskReadiness } from '../dist/aidlc/task-contract.js';
import { createConsolidatedRegistry } from '../dist/mcp/consolidated.js';

async function project(t, hooks = { taskGate: 'auto-low-risk' }) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-agy-')));
  // A background index may still run in the folder, and Windows refuses to delete it until then.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, 'src/index.ts'), 'export const value = 1;\n');
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks }));
  await writeFile(path.join(root, '.graphward/install-manifest.json'), JSON.stringify({ schemaVersion: 1 }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init'); git('config', 'user.email', 't@t.co'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-m', 'base');
  return root;
}
/** The PreToolUse payload agy sends for an edit tool call. */
const agyEdit = async (root, lastUserInput, session = 'conv-1') => {
  const raw = JSON.stringify({ conversationId: session, hookEventName: 'PreToolUse', cwd: root, workspacePaths: [root], stepIdx: 3, ...(lastUserInput === undefined ? {} : { lastUserInput }), toolCall: { name: 'replace_file_content', args: { TargetFile: path.join(root, 'src/index.ts'), TargetContent: '1', ReplacementContent: '2' } } });
  return JSON.parse((await runHook('pre-tool-use', root, normalizeInput('antigravity', raw), 'antigravity')).stdout);
};

test('lastUserInput becomes the hook prompt', () => {
  assert.equal(normalizeInput('antigravity', JSON.stringify({ hookEventName: 'PreToolUse', lastUserInput: 'Fix it' })).prompt, 'Fix it');
  assert.equal(normalizeInput('antigravity-cli', JSON.stringify({ hookEventName: 'Stop', lastUserInput: '  ' })).prompt, undefined);
});

test('a bug-fix prompt lets the first Antigravity edit through with a prompt-derived contract', async t => {
  const root = await project(t);
  assert.equal((await agyEdit(root, undefined)).decision, 'deny', 'without the prompt the gate still denies');
  const out = await agyEdit(root, 'Please fix the bug in src/index.ts where value is wrong');
  assert.equal(out.decision, 'allow', JSON.stringify(out));
  const task = await resolveSessionTask(root, 'antigravity', 'conv-1');
  assert.deepEqual(task.contract.scope, ['src/index.ts']);
  assert.equal(task.confirmation.assurance, 'prompt-derived');
});

test('a prompt that needs approval still denies, and pasting the challenge as the next message approves it', async t => {
  const root = await project(t);
  const vague = 'Add authentication to the admin endpoints';
  assert.equal((await agyEdit(root, vague)).decision, 'deny');
  const proposal = await proposeTask(root, { kind: 'feature', request: vague, intendedUsers: ['admins'], behavior: ['login required'], nonGoals: [], acceptanceCriteria: ['tests pass'], scope: ['src/index.ts'], constraints: [], questions: [] }, { host: 'antigravity', sessionId: 'conv-1' });
  assert.equal(proposal.status, 'confirmation-required');
  await agyEdit(root, confirmationChallenge(proposal.task));
  const task = await resolveSessionTask(root, 'antigravity', 'conv-1');
  assert.equal(task.confirmation?.source, 'host-user-prompt', 'the user message carrying the exact challenge confirms the task');
});

test('the no-contract blocker shows the contract shape, and MCP argument errors show the schema', async t => {
  const root = await project(t, {});
  const readiness = await checkTaskReadiness(root, { host: 'antigravity', sessionId: 'conv-1', files: ['src/index.ts'] });
  assert.match(readiness.blockers[0], /"contract":\{"kind":"fix","request":/);
  assert.match(readiness.blockers[0], /"host":"antigravity","sessionId":"conv-1"/);
  const registry = await createConsolidatedRegistry(root);
  await assert.rejects(registry.execute('propose_task_contract', { root, host: 'antigravity', sessionId: 'conv-1', summary: 'Rename x' }), error => {
    assert.match(error.message, /^contract is required\. Expected arguments for propose_task_contract: \{/);
    assert.match(error.message, /"acceptanceCriteria"/);
    return true;
  });
});
