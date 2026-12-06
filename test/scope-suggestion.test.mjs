/**
 * GraphWard-suggested scope and graph-adjacent extensions. In round 7 a small model scoped a CLI
 * flag feature to the module but not to the command file; after approval the gate blocked the edit
 * and the task was lost. The graph already linked the two files.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { suggestScope } from '../dist/aidlc/scope-suggestion.js';
import { proposeTask, observeUserPrompt, confirmationChallenge, checkTaskReadiness, loadTask, MAX_SCOPE_EXTENSIONS } from '../dist/aidlc/task-contract.js';
import { createConsolidatedRegistry } from '../dist/mcp/consolidated.js';

async function project(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-scope-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    'src/freshness.ts': 'export function computeFreshness() { return "Proceed"; }\n',
    'src/cli.ts': 'import { computeFreshness } from "./freshness.js";\nexport function freshnessCommand(args: string[]) { return computeFreshness(); }\n',
    'src/health.ts': 'import { computeFreshness } from "./freshness.js";\nexport const health = () => computeFreshness();\n',
    'src/other.ts': 'export const unrelated = 1;\n',
    'src/auth/token.ts': 'import { computeFreshness } from "../freshness.js";\nexport const token = computeFreshness;\n',
    'test/freshness.test.mjs': 'import { computeFreshness } from "../src/freshness.js";\n',
  };
  for (const [rel, content] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, rel)), { recursive: true }); await writeFile(path.join(root, rel), content); }
  const node = (id, p) => ({ id, kind: 'module', label: id, path: p });
  const edge = (from, to) => ({ from, to, relation: 'imports' });
  await mkdir(path.join(root, '.graphward/graph'), { recursive: true });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { taskGate: 'confirm' } }));
  await writeFile(path.join(root, '.graphward/graph/dependency-graph.json'), JSON.stringify({
    nodes: [node('m:fresh', 'src/freshness.ts'), node('m:cli', 'src/cli.ts'), node('m:health', 'src/health.ts'), node('m:other', 'src/other.ts'), node('m:auth', 'src/auth/token.ts'), node('m:test', 'test/freshness.test.mjs')],
    edges: [edge('m:cli', 'm:fresh'), edge('m:health', 'm:fresh'), edge('m:auth', 'm:fresh'), edge('m:test', 'm:fresh')],
  }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init'); git('config', 'user.email', 't@t.co'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-m', 'base');
  return root;
}
const feature = scope => ({ kind: 'feature', request: 'Add a --fail-on-stale flag to the freshness command so freshnessCommand exits with status 2', intendedUsers: ['dev'], behavior: ['exit 2 when stale'], nonGoals: [], acceptanceCriteria: ['tests pass'], scope, constraints: [], questions: [] });

test('the command file a feature needs is suggested from the request and the graph', async t => {
  const root = await project(t);
  const advice = await suggestScope(root, feature(['src/freshness.ts']), file => file === 'src/freshness.ts');
  const cli = advice.missing.find(item => item.file === 'src/cli.ts');
  assert.ok(cli, JSON.stringify(advice.missing));
  assert.equal(cli.confidence, 'high');
  assert.match(cli.reason, /freshnessCommand|imports src\/freshness\.ts/);
  assert.ok(!advice.missing.some(item => item.file === 'src/other.ts'), 'unrelated files are not suggested');
});

test('propose_task_contract adds high-confidence files to a feature, but never to a fix', async t => {
  const root = await project(t);
  const registry = await createConsolidatedRegistry(root);
  const proposed = await registry.execute('propose_task_contract', { contract: feature(['src/freshness.ts']), host: 'claude-code', sessionId: 's' });
  assert.ok(proposed.task.contract.scope.includes('src/cli.ts'), JSON.stringify(proposed.scopeAdvice));
  assert.ok(proposed.scopeAdvice.added.some(item => item.file === 'src/cli.ts'));
  assert.ok(!proposed.task.contract.scope.includes('src/auth/token.ts'), 'sensitive paths are never added');
  const fix = await registry.execute('propose_task_contract', { contract: { ...feature(['src/freshness.ts']), kind: 'fix' }, host: 'claude-code', sessionId: 'f', taskId: 'fix' });
  assert.deepEqual(fix.task.contract.scope, ['src/freshness.ts']);
  assert.ok(Array.isArray(fix.scopeAdvice.stillMissing));
});

// 2026-11-30 Antigravity benchmark: a one-file rename proposal came back with "scope has 7 entries
// (limit 6)" every time, because six suggestions were added before the auto-approval check. The
// agent re-proposed ten times (33M tokens). Under auto-low-risk only what still fits is added.
test('under auto-low-risk, suggested files never push a refactor past the auto-approval limit', async t => {
  const root = await project(t);
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { taskGate: 'auto-low-risk' } }));
  const registry = await createConsolidatedRegistry(root);
  const refactor = scope => ({ ...feature(scope), kind: 'refactor' });
  const full = ['src/freshness.ts', 'src/other.ts', 'src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'];
  const atLimit = await registry.execute('propose_task_contract', { contract: refactor(full), host: 'antigravity', sessionId: 'a' });
  assert.deepEqual(atLimit.task.contract.scope, full, 'a scope already at the limit gains nothing');
  assert.ok(atLimit.scopeAdvice.stillMissing.some(item => item.file === 'src/cli.ts'), 'the suggestion is still reported');
  const roomForOne = await registry.execute('propose_task_contract', { contract: refactor(full.slice(0, 5)), host: 'antigravity', sessionId: 'b', taskId: 'b' });
  assert.ok(roomForOne.task.contract.scope.length <= 6, JSON.stringify(roomForOne.task.contract.scope));
  assert.equal(roomForOne.scopeAdvice.added.length, 1);
  assert.ok(!(roomForOne.autoConfirmation?.reasons ?? []).some(reason => /entries \(limit/.test(reason)), JSON.stringify(roomForOne.autoConfirmation));
});

async function approved(root, scope) {
  const proposal = await proposeTask(root, feature(scope), { taskId: 'approved', host: 'claude-code', sessionId: 's' });
  await observeUserPrompt(root, 'claude-code', 's', confirmationChallenge(proposal.task));
  return proposal.task;
}
const ready = (root, file) => checkTaskReadiness(root, { host: 'claude-code', sessionId: 's', stage: 'requirements', files: [file] });

test('an approved contract extends to a graph-linked file, and records it', async t => {
  const root = await project(t);
  await approved(root, ['src/freshness.ts']);
  const result = await ready(root, 'src/cli.ts');
  assert.equal(result.ready, true, result.blockers.join('; '));
  const task = await loadTask(root, 'approved');
  assert.deepEqual(task.scopeExtensions.map(item => item.file), ['src/cli.ts']);
  assert.match(task.scopeExtensions[0].reason, /imports src\/freshness\.ts/);
  assert.equal(task.revision, 1, 'the approval stays valid: no new revision');
});

test('unlinked and sensitive files, and extensions beyond the cap, still need approval', async t => {
  const root = await project(t);
  await approved(root, ['src/freshness.ts']);
  const unlinked = await ready(root, 'src/other.ts');
  assert.equal(unlinked.ready, false);
  assert.ok(unlinked.blockers.some(blocker => /no direct graph link/.test(blocker)));
  const sensitive = await ready(root, 'src/auth/token.ts');
  assert.equal(sensitive.ready, false);
  assert.ok(sensitive.blockers.some(blocker => /sensitive/.test(blocker)));
  assert.equal(MAX_SCOPE_EXTENSIONS, 3);
  for (const file of ['src/cli.ts', 'src/health.ts', 'test/freshness.test.mjs']) assert.equal((await ready(root, file)).ready, true, file);
  await writeFile(path.join(root, 'src/more.ts'), 'import "./freshness.js";\n');
  const graphPath = path.join(root, '.graphward/graph/dependency-graph.json');
  const graph = JSON.parse(await readFile(graphPath, 'utf8'));
  graph.nodes.push({ id: 'm:more', kind: 'module', label: 'more', path: 'src/more.ts' }); graph.edges.push({ from: 'm:more', to: 'm:fresh', relation: 'imports' });
  await writeFile(graphPath, JSON.stringify(graph));
  const beyond = await ready(root, 'src/more.ts');
  assert.equal(beyond.ready, false);
  assert.ok(beyond.blockers.some(blocker => /capped at 3/.test(blocker)));
});

test('an unapproved contract is never extended', async t => {
  const root = await project(t);
  await proposeTask(root, feature(['src/freshness.ts']), { taskId: 'pending', host: 'claude-code', sessionId: 's' });
  assert.equal((await ready(root, 'src/cli.ts')).ready, false);
  assert.equal((await loadTask(root, 'pending')).scopeExtensions, undefined);
});

test('one weak signal alone is only a medium-confidence hint', async t => {
  const root = await project(t);
  // health.ts references computeFreshness but the request is not a rename, and no retrieval or
  // graph link to the proposed scope corroborates it beyond that single mention.
  const advice = await suggestScope(root, { ...feature(['src/other.ts']), request: 'Add a --fail-on-stale flag that makes computeFreshness callers exit with status 2' }, file => file === 'src/other.ts', { cceDeadlineMs: 500 });
  const health = advice.suggestions.find(item => item.file === 'src/health.ts');
  if (health && !/retrieval/.test(health.reason)) assert.equal(health.confidence, 'medium', JSON.stringify(health));
  // A rename makes every reference a real part of the change.
  const rename = await suggestScope(root, { ...feature(['src/freshness.ts']), kind: 'refactor', request: 'Rename computeFreshness to computeDrift and update every caller' }, file => file === 'src/freshness.ts', { cceDeadlineMs: 500 });
  assert.equal(rename.suggestions.find(item => item.file === 'src/health.ts')?.confidence, 'high');
});
