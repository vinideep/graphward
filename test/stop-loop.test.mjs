/**
 * The 2026-11-25 Stop loop: 55 blocks in one session. A leftover child config captured the hook,
 * repeated blocks could not end, and a suite longer than a foreground command could never finish.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHook, normalizeInput } from '../dist/hooks/index.js';
import { changedSinceBaseline, coverageFor, planAffectedRun, readRecords, runVerification, runningVerification } from '../dist/verify/index.js';
import { narrowableCommand } from '../dist/verify/test-commands.js';
import { selectAffectedTests } from '../dist/verify/impact.js';
import { buildGraph, ensureFreshGraph, GRAPH_BUILDER } from '../dist/graph/index.js';
import { chooseRecommendedHookSettings, unsetRecommendedHookSettings } from '../dist/config/index.js';
import { quoteFileArguments } from '../dist/runtime/invocation.js';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli', 'index.js');
const temp = async (t, prefix = 'gw-stoploop-') => { const root = await realpath(await mkdtemp(path.join(tmpdir(), prefix))); t.after(() => rm(root, { recursive: true, force: true })); return root; };
const config = (root, hooks) => mkdir(path.join(root, '.graphward'), { recursive: true }).then(() => writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ schemaVersion: 2, providers: { policy: 'native' }, hooks })));
const gitInit = dir => { const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }); git('init'); git('config', 'user.email', 't@t.co'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-qm', 'base'); };
const env = { ...process.env }; delete env.GRAPHWARD_VERIFYING; delete env.NODE_TEST_CONTEXT;
// Check commands here are POSIX shell; the code under test is shared with Windows.
const posix = { skip: process.platform === 'win32' ? 'POSIX check commands' : false };
// Resolves once `probe` returns a truthy value.
const until = async (probe, ms = 15_000) => { const end = Date.now() + ms; for (;;) { const value = await probe(); if (value) return value; if (Date.now() > end) throw new Error('timed out waiting'); await new Promise(r => setTimeout(r, 50)); } };

/** A folder that is not a git repository, holding a `backend` repository with a leftover config. */
async function umbrella(t, command) {
  const root = await temp(t);
  const backend = path.join(root, 'backend');
  await mkdir(path.join(backend, 'app'), { recursive: true });
  await writeFile(path.join(backend, 'app/x.py'), 'a = 1\n');
  gitInit(backend);
  await config(root, { verifyCommands: [command] });
  await writeFile(path.join(root, '.graphward/install-manifest.json'), '{}');
  await config(backend, { verifyCommands: ['exit 1'] });
  await writeFile(path.join(backend, 'app/x.py'), 'a = 2\n');
  const hook = (event, cwd, extra = {}) => spawnSync(process.execPath, [cli, 'hook', event, '--host', 'claude-code'], { cwd, encoding: 'utf8', env: { ...env, CLAUDE_PROJECT_DIR: root }, input: JSON.stringify({ session_id: 's', cwd, ...extra }) });
  hook('post-tool-use', backend, { tool_name: 'Edit', tool_input: { file_path: path.join(backend, 'app/x.py') } });
  const stop = (cwd, extra) => { const out = hook('stop', cwd, extra).stdout; return out ? JSON.parse(out) : {}; };
  return { root, backend, stop };
}

test('a pass at the project root satisfies Stop from a child folder with a leftover config', async t => {
  const { root, backend, stop } = await umbrella(t, 'exit 0');
  const blocked = stop(backend);
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /backend\/app\/x\.py/);
  assert.ok([`verify '${root}'`, `verify "${root}"`, `verify ${root}`].some(text => blocked.reason.includes(text)), blocked.reason);
  assert.equal(spawnSync(process.execPath, [cli, 'verify', root], { encoding: 'utf8', env }).status, 0);
  assert.deepEqual(stop(backend), {});
  assert.deepEqual(stop(root), {});
});

test('Stop blocks once per unchanged state, then ends the turn as not verified without a record', async t => {
  const { root, backend, stop } = await umbrella(t, 'exit 0');
  assert.equal(stop(backend).decision, 'block');
  for (let attempt = 0; attempt < 3; attempt++) {
    const repeated = stop(backend, { stop_hook_active: true });
    assert.equal(repeated.decision, undefined);
    assert.match(repeated.systemMessage, /NOT VERIFIED/);
  }
  assert.equal((await readRecords(root)).length, 0);
  await writeFile(path.join(backend, 'app/x.py'), 'a = 3\n');
  assert.equal(stop(backend, { stop_hook_active: true }).decision, 'block', 'a new state is blocked again');
  assert.equal(stop(backend).decision, 'block', 'a new turn is blocked again');
});

test('a failed verification still blocks, with its failure', posix, async t => {
  const { root, stop } = await umbrella(t, 'echo broken-check; exit 3');
  assert.equal(stop(root).decision, 'block');
  assert.equal(spawnSync(process.execPath, [cli, 'verify', root], { encoding: 'utf8', env }).status, 1);
  const blocked = stop(root, { stop_hook_active: true });
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /FAILED[\s\S]*broken-check/);
});

test('a verify already running lets the turn end, until the files it is checking change', posix, async t => {
  const { root, backend, stop } = await umbrella(t, 'sleep 20');
  const child = spawn(process.execPath, [cli, 'verify', root], { env, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await until(() => runningVerification(root));
  const waiting = stop(backend);
  assert.equal(waiting.decision, undefined);
  assert.match(waiting.systemMessage, /not verified yet.*still running/);
  await writeFile(path.join(backend, 'app/x.py'), 'a = 4\n');
  const stale = stop(backend);
  assert.equal(stale.decision, 'block');
  assert.match(stale.reason, /started before backend\/app\/x\.py changed/);
  // Interrupting it stops the check, leaves no marker and no verdict.
  const exited = new Promise(resolve => child.on('exit', resolve));
  child.kill('SIGTERM');
  assert.equal(await exited, 130);
  assert.equal(await runningVerification(root), undefined);
  assert.equal((await readRecords(root)).length, 0);
  // A marker whose process is gone is not a running verification.
  await writeFile(path.join(root, '.graphward/.verify/running.json'), JSON.stringify({ pid: 2 ** 22 + 12345, hostname: (await import('node:os')).hostname(), token: 'x', startedAt: new Date().toISOString(), plannedCommands: [], files: {} }));
  assert.equal(await runningVerification(root), undefined);
});

test('a second verify waits for the running one and uses its result', posix, async t => {
  const root = await temp(t);
  await writeFile(path.join(root, 'a.py'), 'a = 1\n');
  await config(root, { verifyCommands: ['sleep 3; echo run >> .graphward/runs.txt'] });
  const first = spawn(process.execPath, [cli, 'verify', root], { env, stdio: 'ignore' });
  await until(() => runningVerification(root));
  const second = spawnSync(process.execPath, [cli, 'verify', root], { encoding: 'utf8', env });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, /already running[\s\S]*Using its result/);
  assert.equal(await readFile(path.join(root, '.graphward/runs.txt'), 'utf8'), 'run\n');
  if (first.exitCode === null) await new Promise(resolve => first.on('exit', resolve));
});

test('an interrupted verify reuses finished checks only for identical content and configuration', posix, async t => {
  const root = await temp(t);
  await writeFile(path.join(root, 'a.py'), 'a = 1\n');
  const first = 'echo one >> .graphward/runs.txt';
  const second = 'test -f .graphward/go';
  await config(root, { verifyCommands: [first, second] });
  const runs = async () => (await readFile(path.join(root, '.graphward/runs.txt'), 'utf8')).trim().split('\n').length;
  assert.equal((await runVerification(root)).record.verdict, 'fail');
  assert.equal(await runs(), 1);
  assert.equal((await runVerification(root)).record.verdict, 'fail');
  assert.equal(await runs(), 1, 'the passed check is reused on identical content');
  assert.equal((await runVerification(root, { resume: false })).record.verdict, 'fail');
  assert.equal(await runs(), 2, '--full reruns everything');
  await writeFile(path.join(root, 'a.py'), 'a = 2\n');
  assert.equal((await runVerification(root)).record.verdict, 'fail');
  assert.equal(await runs(), 3, 'changed content is checked again');
  await writeFile(path.join(root, '.graphward/go'), '');
  const { record } = await runVerification(root);
  assert.equal(record.verdict, 'pass');
  assert.ok(record.commands[0].passedAt);
  assert.equal(record.requiredChecksSatisfied, true);
  assert.equal(await runs(), 3);
  assert.equal(existsSync(path.join(root, '.graphward/.verify/progress.json')), false);
  await writeFile(path.join(root, 'a.py'), 'a = 3\n');
  assert.equal((await coverageFor(root, ['a.py'])).covered, false);
});

test('Stop asks for a background run when the last full run exceeded the foreground limit', async t => {
  const { root, stop } = await umbrella(t, 'exit 0');
  await runVerification(root);
  const file = path.join(root, '.graphward/.verify/verification-records.json');
  const records = JSON.parse(await readFile(file, 'utf8'));
  records[0].commands[0].durationMs = 13 * 60_000;
  const { createHash } = await import('node:crypto');
  delete records[0].verificationHash;
  records[0].verificationHash = createHash('sha256').update(JSON.stringify(records[0])).digest('hex');
  await writeFile(file, JSON.stringify(records));
  await writeFile(path.join(root, 'backend/app/x.py'), 'a = 9\n');
  assert.match(stop(root).reason, /about 13 minutes[\s\S]*in the background/);
});

test('Cursor reports repeated stops through loop_count', () => {
  assert.equal(normalizeInput('cursor', JSON.stringify({ hook_event_name: 'stop', loop_count: 1 })).stop_hook_active, true);
  assert.equal(normalizeInput('cursor', JSON.stringify({ hook_event_name: 'stop', loop_count: 0 })).stop_hook_active, false);
});

test('Antigravity reports repeated stops through executionNum, and a repeat on unchanged files ends the turn', async t => {
  assert.equal(normalizeInput('antigravity', JSON.stringify({ hookEventName: 'Stop', executionNum: 1 })).stop_hook_active, true);
  assert.equal(normalizeInput('antigravity-cli', JSON.stringify({ hookEventName: 'Stop', continuationActive: true })).stop_hook_active, true);
  assert.equal(normalizeInput('antigravity', JSON.stringify({ hookEventName: 'Stop', executionNum: 0 })).stop_hook_active, undefined);

  const root = await temp(t);
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src/a.ts'), 'export const a = 1;\n');
  gitInit(root);
  await config(root, { verifyCommands: ['exit 0'] });
  await writeFile(path.join(root, 'src/a.ts'), 'export const a = 2;\n');
  // The payload Antigravity CLI sends (captured 2026-11-27): no stop_hook_active, executionNum counts repeats.
  const stop = executionNum => JSON.parse(spawnSync(process.execPath, [cli, 'hook', 'stop', '--host', 'antigravity'], { cwd: root, encoding: 'utf8', env, input: JSON.stringify({ conversationId: 'c1', hookEventName: 'Stop', executionNum, continuationActive: false, fullyIdle: true, cwd: root, workspacePaths: [root] }) }).stdout || '{}');
  assert.equal(stop(0).decision, 'continue', 'the first Stop of a prompt asks for verification');
  assert.deepEqual(stop(1), {}, 'a repeat on the same bytes ends the turn instead of blocking again');
  assert.deepEqual(stop(2), {});
  assert.equal(stop(0).decision, 'continue', 'the next prompt starts over');
  assert.equal((await readRecords(root)).length, 0, 'ending the turn is not verification');
});

test('pytest and folder-scoped commands can be narrowed; anything ambiguous cannot', async t => {
  const root = await temp(t);
  await mkdir(path.join(root, 'frontend'));
  await writeFile(path.join(root, 'frontend/package.json'), JSON.stringify({ scripts: { 'test:run': 'vitest run', lint: 'eslint' } }));
  const narrow = async (command, files) => { const runner = await narrowableCommand(root, command); return runner && files.every(runner.accepts) ? runner.narrow(files) : undefined; };
  const q = file => quoteFileArguments([file]); // double quotes on Windows
  const real = 'cd backend && LC_ALL=en_US.UTF-8 "$HOME/.venvs/x-py311/bin/python" -m pytest -q -p no:cacheprovider --timeout=60';
  assert.equal(await narrow(real, ['backend/tests/test_a.py']), `${real} ${q('tests/test_a.py')}`);
  assert.equal(await narrow('pytest -q', ['tests/test_a.py']), `pytest -q ${q('tests/test_a.py')}`);
  assert.equal(await narrow('cd frontend && npm run test:run', ['frontend/__tests__/a.test.ts']), `cd frontend && npx vitest run ${q('__tests__/a.test.ts')}`);
  assert.equal(await narrow(real, ['frontend/a.test.ts']), undefined);
  for (const command of ['pytest tests/unit', 'pytest -k "a b"', 'pytest -q && echo ok', 'pytest -q | tail', 'cd ../x && pytest', 'cd /abs && pytest', 'echo pytest', 'cd frontend && npm run lint', 'make test', 'pytest --foo bar'])
    assert.equal(await narrowableCommand(root, command), undefined, command);
});

test('Python project imports resolve to files, and packages stay packages', async t => {
  const root = await temp(t);
  const files = {
    // The repository folder is itself marked as a package, as in the project that hit this.
    'backend/__init__.py': '', 'backend/requirements.txt': '',
    'backend/app/__init__.py': '', 'backend/app/core/__init__.py': '', 'backend/app/core/auth.py': 'x = 1\n', 'backend/app/core/logging.py': 'import logging\n',
    'backend/app/routes.py': 'from app.core import (\n    auth,  # comment\n    logging as applog,\n)\nimport os\n', 'backend/app/rel.py': 'from .core import auth\nfrom . import routes\n',
    'backend/tests/helpers.py': 'import app.core.auth\n', 'backend/tests/test_auth.py': 'from app.core import auth\n', 'backend/tests/test_help.py': 'from helpers import y\n',
  };
  for (const [file, body] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), body); }
  await config(root, {});
  await buildGraph(root);
  const graph = JSON.parse(await readFile(path.join(root, '.graphward/graph/dependency-graph.json'), 'utf8'));
  assert.equal(graph.builder, GRAPH_BUILDER);
  const imports = id => graph.edges.filter(e => e.from === `module:${id}` && e.relation === 'imports').map(e => e.to).sort();
  assert.deepEqual(imports('backend/app/routes'), ['module:backend/app/core/__init__', 'module:backend/app/core/auth', 'module:backend/app/core/logging', 'pkg:os']);
  assert.deepEqual(imports('backend/app/core/logging'), ['pkg:logging'], 'a package sibling never shadows the standard library');
  assert.deepEqual(imports('backend/app/rel'), ['module:backend/app/__init__', 'module:backend/app/core/__init__', 'module:backend/app/core/auth', 'module:backend/app/routes']);
  assert.deepEqual(imports('backend/tests/test_help'), ['module:backend/tests/helpers']);
  assert.deepEqual(selectAffectedTests(['backend/app/core/auth.py'], graph).tests, ['backend/tests/test_auth.py', 'backend/tests/test_help.py']);
  assert.deepEqual(selectAffectedTests(['backend/tests/helpers.py'], graph).tests, ['backend/tests/test_help.py'], 'a helper runs the tests that use it, never itself');
  for (const file of ['backend/tests/conftest.py', 'backend/app/__init__.py', 'backend/requirements.txt', 'backend/pyproject.toml']) assert.deepEqual(selectAffectedTests([file], graph).global, [file]);

  // A graph built before this resolution existed is rebuilt rather than trusted.
  delete graph.builder; graph.edges = graph.edges.filter(e => e.to !== 'module:backend/app/core/auth');
  await writeFile(path.join(root, '.graphward/graph/dependency-graph.json'), JSON.stringify(graph));
  const fresh = await ensureFreshGraph(root);
  assert.equal(fresh.mode, 'full');
});

test('a multi-repository folder verifies only affected tests, measured against its last full pass', posix, async t => {
  const root = await temp(t);
  const files = {
    'backend/app/__init__.py': '', 'backend/app/a.py': 'a = 1\n', 'backend/app/b.py': 'b = 1\n', 'backend/tests/test_a.py': 'from app import a\n', 'backend/tests/test_b.py': 'from app import b\n',
    'frontend/package.json': JSON.stringify({ scripts: { test: 'vitest run' } }), 'frontend/x.js': 'export const x = 1;\n', 'frontend/x.test.js': 'import "./x.js";\n',
    // A stand-in runner that records what it was asked to run.
    'backend/pytest': '#!/bin/sh\necho "$@" >> ../.graphward/ran.txt\n',
  };
  for (const [file, body] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), body); }
  execFileSync('chmod', ['+x', path.join(root, 'backend/pytest')]);
  gitInit(path.join(root, 'backend')); gitInit(path.join(root, 'frontend'));
  const commands = ['cd backend && ./pytest -q', 'echo lint'];
  await config(root, { verifyScope: 'affected', verifyCommands: commands });
  await buildGraph(root);
  assert.equal(await changedSinceBaseline(root), undefined, 'nothing to measure against before the first full pass');
  assert.equal((await runVerification(root, { affected: true })).record.mode, 'baseline');
  await writeFile(path.join(root, 'backend/app/a.py'), 'a = 2\n');
  assert.deepEqual((await changedSinceBaseline(root)).files, ['backend/app/a.py']);
  const { record } = await runVerification(root, { affected: true });
  assert.equal(record.mode, 'impact', record.selectionReason);
  assert.equal(record.requiredChecksSatisfied, true);
  assert.deepEqual(record.commands.map(run => run.command), ["cd backend && ./pytest -q 'tests/test_a.py'", 'echo lint']);
  assert.equal((await coverageFor(root, ['backend/app/a.py'])).covered, true);
  // The next change is measured from that pass; an unmapped one still runs everything.
  await writeFile(path.join(root, 'backend/app/b.py'), 'b = 2\n');
  assert.deepEqual((await changedSinceBaseline(root)).files, ['backend/app/b.py']);
  await writeFile(path.join(root, 'backend/app/lonely.py'), 'c = 1\n');
  assert.equal((await runVerification(root, { affected: true })).record.mode, 'baseline');
  assert.equal((await readFile(path.join(root, '.graphward/ran.txt'), 'utf8')), "-q\n-q tests/test_a.py\n-q\n");
  // A selected test no command can run on its own is never silently skipped.
  const plan = await planAffectedRun(root, ['cd backend && ./pytest -q'], ['frontend/x.js']);
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /no required test command can run frontend\/x\.test\.js/);
});

test('without a full pass, an affected run outside git vouches only for the files it was given', posix, async t => {
  const root = await temp(t);
  await writeFile(path.join(root, 'a.py'), 'a = 1\n'); await writeFile(path.join(root, 'b.py'), 'b = 1\n'); await writeFile(path.join(root, 'test_a.py'), 'import a\n');
  await writeFile(path.join(root, 'pytest'), '#!/bin/sh\nexit 0\n'); execFileSync('chmod', ['+x', path.join(root, 'pytest')]);
  await config(root, { verifyScope: 'affected', verifyCommands: ['./pytest'] });
  await buildGraph(root);
  const { record } = await runVerification(root, { affected: true, affectedOnly: true, changedFiles: ['a.py'] });
  assert.equal(record.verdict, 'pass');
  assert.equal((await coverageFor(root, ['a.py'])).covered, true);
  assert.equal((await coverageFor(root, ['b.py'])).covered, false);
  assert.equal(await changedSinceBaseline(root), undefined);
});

test('recommended settings are offered for unset keys only, and either answer is remembered', async t => {
  const root = await temp(t);
  await config(root, { verifyCommands: ['x'], taskGate: 'confirm' });
  assert.deepEqual((await unsetRecommendedHookSettings(root)).map(s => s.key), ['verifyScope', 'stopVerify', 'promptContext', 'promptTriage']);
  await chooseRecommendedHookSettings(root, true);
  const on = JSON.parse(await readFile(path.join(root, '.graphward/gw.config.json'), 'utf8')).hooks;
  assert.deepEqual([on.verifyScope, on.stopVerify, on.taskGate, on.verifyCommands], ['affected', 'auto', 'confirm', ['x']]);
  assert.deepEqual(await unsetRecommendedHookSettings(root), []);
  const declined = await temp(t);
  await config(declined, {});
  await chooseRecommendedHookSettings(declined, false);
  assert.deepEqual(await unsetRecommendedHookSettings(declined), []);
  assert.equal(JSON.parse(await readFile(path.join(declined, '.graphward/gw.config.json'), 'utf8')).hooks.verifyScope, 'full');
});

test('update without a terminal names unset settings and changes none', async t => {
  const root = await temp(t);
  await writeFile(path.join(root, 'a.js'), 'export const a = 1;\n');
  gitInit(root);
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', env: { ...env, NO_COLOR: '1', CI: '' } });
  assert.equal(run('--yes', '--lightweight', '--ide', 'claude-code').status, 0);
  await config(root, {});
  const before = JSON.parse(await readFile(path.join(root, '.graphward/gw.config.json'), 'utf8')).hooks;
  const updated = run('update');
  assert.match(updated.stdout, /Recommended settings not chosen yet: verifyScope/);
  const after = JSON.parse(await readFile(path.join(root, '.graphward/gw.config.json'), 'utf8')).hooks;
  assert.equal(after.verifyScope, before.verifyScope);
});
