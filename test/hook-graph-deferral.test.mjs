/**
 * The 2026-11-29 Antigravity benchmark: auto-scoping the first edit prepared task context inside
 * the PreToolUse hook, and a graph stamped with a commit missing from history forced a full
 * rebuild there (~30 s CPU, 167 s under load). The host killed the hook at 30 s, the rebuilt graph
 * was never saved, and every later edit started the rebuild again. The hook fast path now leaves
 * full rebuilds to a background job.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildGraph, ensureFreshGraph } from '../dist/graph/index.js';
import { prepareTaskContext, GRAPH_DEFERRED_NOTE } from '../dist/context/preparation.js';
import { runHook, normalizeInput } from '../dist/hooks/index.js';
import { getEngineeringContext, CLAIMS_SKIPPED_NOTE } from '../dist/context/orchestrator.js';
import { deriveClaims } from '../dist/claims/index.js';

process.env.GRAPHWARD_NO_BACKGROUND_INDEX = '1';

async function project(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-defer-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, 'src/index.ts'), 'export const value = 1;\n');
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { taskGate: 'auto-low-risk' } }));
  await writeFile(path.join(root, '.graphward/install-manifest.json'), JSON.stringify({ schemaVersion: 1 }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init'); git('config', 'user.email', 't@t.co'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-m', 'base');
  return root;
}
const graphPath = root => path.join(root, '.graphward/graph/dependency-graph.json');
/** A graph copied from another checkout: its stamp commit is not in this repository's history. */
async function foreignGraph(root) {
  await buildGraph(root, { write: true });
  const graph = JSON.parse(await readFile(graphPath(root), 'utf8'));
  await writeFile(graphPath(root), JSON.stringify({ ...graph, commit: '0'.repeat(40), workspaceHash: 'f'.repeat(64) }));
}

test('ensureFreshGraph defers a needed full rebuild only when asked', async t => {
  const root = await project(t);
  assert.deepEqual(await ensureFreshGraph(root, { deferFull: true }), { refreshed: false, deferredFull: true });
  assert.equal(existsSync(graphPath(root)), false, 'no graph is built in-process');
  await foreignGraph(root);
  assert.equal((await ensureFreshGraph(root, { deferFull: true })).deferredFull, true);
  assert.equal(JSON.parse(await readFile(graphPath(root), 'utf8')).commit, '0'.repeat(40));
  assert.deepEqual(await ensureFreshGraph(root), { refreshed: true, mode: 'full' }, 'other callers still rebuild');
  assert.notEqual(JSON.parse(await readFile(graphPath(root), 'utf8')).commit, '0'.repeat(40));
});

test('fast preparation stays ready without rebuilding a foreign graph in-process', async t => {
  const root = await project(t);
  await foreignGraph(root);
  const receipt = await prepareTaskContext(root, { deferProviders: true, timeoutMs: 20_000 });
  assert.equal(receipt.status, 'ready');
  assert.equal(receipt.requiresDecision, false);
  assert.ok(receipt.unknowns.some(message => message.startsWith(GRAPH_DEFERRED_NOTE)));
  assert.equal(JSON.parse(await readFile(graphPath(root), 'utf8')).commit, '0'.repeat(40));
});

test('an auto-scoped edit is allowed while the graph rebuild is deferred', async t => {
  const root = await project(t);
  await foreignGraph(root);
  const raw = JSON.stringify({ conversationId: 'conv-1', hookEventName: 'PreToolUse', cwd: root, workspacePaths: [root], lastUserInput: 'Fix the bug in src/index.ts: value should be 2', toolCall: { name: 'replace_file_content', args: { TargetFile: path.join(root, 'src/index.ts'), TargetContent: '1', ReplacementContent: '2' } } });
  const result = JSON.parse((await runHook('pre-tool-use', root, normalizeInput('antigravity', raw), 'antigravity')).stdout);
  assert.equal(result.decision, 'allow', result.reason);
  assert.equal(JSON.parse(await readFile(graphPath(root), 'utf8')).commit, '0'.repeat(40), 'the hook left the rebuild to the background job');
  const tasksDir = path.join(root, '.graphward/aidlc/tasks');
  const [taskFile] = (await readdir(tasksDir)).filter(name => name.endsWith('.json'));
  const task = JSON.parse(await readFile(path.join(tasksDir, taskFile), 'utf8'));
  assert.ok(task.context.unknowns.includes(CLAIMS_SKIPPED_NOTE), 'the hook bound context without re-deriving claims');
});

// Same benchmark, next run: setup now fit, but binding the task built a context pack whose claim
// check rebuilt the whole graph in memory (~5 s idle, past 30 s under indexing load). The hook
// never shows that pack, so it skips the check; every other caller still verifies claims.
test('skipClaims leaves claim verification out of the pack and the default keeps it', async t => {
  const root = await project(t);
  await buildGraph(root, { write: true });
  await deriveClaims(root);
  const request = { task: 'Fix the bug in src/index.ts', files: ['src/index.ts'] };
  const checked = await getEngineeringContext(root, request);
  assert.ok(checked.claims.length > 0, 'default packs carry verified claims');
  assert.ok(!checked.unknowns.includes(CLAIMS_SKIPPED_NOTE));
  const skipped = await getEngineeringContext(root, request, { skipClaims: true });
  assert.deepEqual(skipped.claims, []);
  assert.ok(skipped.unknowns.includes(CLAIMS_SKIPPED_NOTE));
});
