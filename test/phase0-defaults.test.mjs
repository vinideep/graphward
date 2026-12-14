/**
 * Phase 0 defaults: no task gate unless a project asks for one, no stale-doc chatter, no rebuild
 * for changes the build does not compile, and a lean instruction block.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runHook } from '../dist/hooks/index.js';
import { proposeTask, checkTaskReadiness } from '../dist/aidlc/task-contract.js';
import { skipBuildWhenUnneeded } from '../dist/verify/index.js';
import { renderAdapters } from '../dist/adapters/index.js';

async function project(t, hooks) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-phase0-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, '.graphward/knowledge-base'), { recursive: true });
  await writeFile(path.join(root, 'src/a.ts'), 'export const a = 1;\n');
  await writeFile(path.join(root, '.graphward/knowledge-base/00-overview.md'), 'Cites [src/a.ts](src/a.ts).\n');
  await writeFile(path.join(root, '.graphward/install-manifest.json'), '{}');
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, ...(hooks ? { hooks } : {}) }));
  return root;
}
const edit = async (root, tool = 'Edit') => (await runHook('pre-tool-use', root, { session_id: 's', cwd: root, tool_name: tool, tool_input: { file_path: path.join(root, 'src/a.ts'), old_string: '1', new_string: '2', command: 'sed -i "" s/1/2/ src/a.ts' } }, 'claude-code')).stdout ?? '';
const denied = out => /"permissionDecision"\s*:\s*"deny"/.test(out);

test('with taskGate unset or off, edits and mutating shell pass with no contract and no notes', async t => {
  for (const hooks of [undefined, { taskGate: 'off' }]) {
    const root = await project(t, hooks);
    assert.equal(await edit(root), '', JSON.stringify(hooks));
    assert.equal(denied(await edit(root, 'Bash')), false);
  }
});

test('a stale gate from an older install is ignored: edits and shell pass', async t => {
  for (const taskGate of ['confirm', 'auto', 'auto-low-risk']) {
    const root = await project(t, { taskGate });
    assert.equal(await edit(root), '', taskGate);
    assert.equal(denied(await edit(root, 'Bash')), false, taskGate);
  }
});

test('under off a proposed contract confirms itself and AI-DLC readiness accepts it', async t => {
  const root = await project(t);
  const contract = { kind: 'feature', request: 'x', intendedUsers: ['dev'], behavior: ['b'], nonGoals: [], acceptanceCriteria: ['c'], scope: ['.github/ci.yml', 'src'], constraints: [], questions: [] };
  const proposal = await proposeTask(root, contract, { taskId: 'off', host: 'claude-code', sessionId: 's' });
  assert.equal(proposal.status, 'confirmed');
  assert.equal(proposal.howToConfirm, undefined);
  const readiness = await checkTaskReadiness(root, { taskId: 'off', stage: 'requirements' });
  assert.ok(!readiness.blockers.some(b => /recorded user confirmation/.test(b)), readiness.blockers.join(' '));
});

test('SessionStart adds no stale-document summary unless strict mode asks for it', async t => {
  const root = await project(t);
  assert.equal((await runHook('session-start', root, { session_id: 's', cwd: root }, 'claude-code')).stdout ?? '', '');
});

test('a test-only or docs-only change skips the leading build step', () => {
  const template = 'npm run build && node --test {files}';
  assert.equal(skipBuildWhenUnneeded(template, ['test/a.test.mjs', 'README.md']), 'node --test {files}');
  assert.equal(skipBuildWhenUnneeded(template, ['src/a.ts']), template);
  assert.equal(skipBuildWhenUnneeded(template, ['src/types.d.ts']), 'node --test {files}');
  assert.equal(skipBuildWhenUnneeded(template, []), template);
  assert.equal(skipBuildWhenUnneeded('pnpm build && vitest run {files}', ['test/x.mjs']), 'vitest run {files}');
  assert.equal(skipBuildWhenUnneeded('node --test {files}', ['test/x.mjs']), 'node --test {files}');
});

test('the lean CLAUDE.md block is the default and stays small', async t => {
  const root = await project(t);
  const claude = (await renderAdapters(['claude-code'], root)).find(item => item.path === 'CLAUDE.md').content;
  assert.match(claude, /find_symbol/);
  assert.doesNotMatch(claude, /Task gate|Approve scope|propose_task_contract/);
  assert.ok(claude.length < 1500, `${claude.length} chars`);
});
