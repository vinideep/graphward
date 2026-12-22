/**
 * Stop no longer re-runs tests the agent just ran and saw pass, and it starts its own run early.
 * Round 13 of the A/B benchmark: a bug fix took 91 s with GraphWard vs 28 s without, and a rename
 * 117 s vs 59 s, mostly Stop running tests again after the agent had run them.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { testSummaryPassed, andChain, commandCovers, responseSucceeded } from '../dist/verify/observed-run.js';
import { runHook, runEarlyVerify } from '../dist/hooks/index.js';
import { readRecords, runningVerification, isLintCommand } from '../dist/verify/index.js';

// When GraphWard's own Stop or early run executes this file, it sets these for its child processes.
// The fixtures here are separate projects, so they must not see them.
for (const name of ['GRAPHWARD_VERIFYING', 'GRAPHWARD_VERIFY_ORIGIN', 'GRAPHWARD_NO_BACKGROUND_VERIFY']) delete process.env[name];

test('a test summary counts only with passes and no failure', () => {
  assert.equal(testSummaryPassed('TAP version 13\n# tests 3\n# pass 3\n# fail 0\n'), true, 'node --test TAP');
  assert.equal(testSummaryPassed('ℹ tests 2\nℹ pass 2\nℹ fail 0\n'), true, 'node --test spec reporter');
  assert.equal(testSummaryPassed(' Test Files  1 passed (1)\n      Tests  4 passed (4)\n'), true, 'vitest');
  assert.equal(testSummaryPassed('======== 12 passed in 0.31s ========'), true, 'pytest');
  assert.equal(testSummaryPassed('test result: ok. 5 passed; 0 failed'), true, 'cargo');
  assert.equal(testSummaryPassed('# pass 2\n# fail 1\n'), false, 'a failure');
  assert.equal(testSummaryPassed('====== 1 failed, 3 passed in 0.2s ======'), false, 'pytest failure');
  assert.equal(testSummaryPassed('Tests  1 failed | 3 passed (4)'), false, 'vitest failure');
  assert.equal(testSummaryPassed('built in 2s'), false, 'no summary at all');
  assert.equal(responseSucceeded({ stdout: '', interrupted: true }), false);
  assert.equal(responseSucceeded({ stdout: '# pass 1', backgroundTaskId: 'b1' }), false, 'a background start ran nothing yet');
});

test('only &&-chains prove every step passed', () => {
  assert.deepEqual(andChain('npm run build && node --test a.mjs 2>&1 | tail -3')?.map(step => step.piped), [false, true]);
  for (const command of ['npm run build; node --test a.mjs', 'npm run build || true && node --test a.mjs', 'node --test a.mjs &', '(cd x && npm test)', 'node --test $(ls test/*.mjs)']) {
    assert.equal(andChain(command), undefined, command);
  }
});

test('the agent command must contain every step Stop would run', () => {
  const root = '/repo';
  const plan = { commands: ["npm run build && node --test 'test/a.test.mjs'"], tests: ['test/a.test.mjs'], replacements: { 'npm test': "npm run build && node --test 'test/a.test.mjs'" } };
  const covers = command => commandCovers(root, command, plan, ['npm test'], isLintCommand);
  assert.equal(covers('npm run build && node --test test/a.test.mjs 2>&1 | tail -5'), true);
  assert.equal(covers('npm run build && node --test ./test/a.test.mjs /repo/test/b.test.mjs'), true, 'extra tests and ./ or absolute paths are fine');
  assert.equal(covers('cd /repo && npm test'), true, 'the required command itself runs every test');
  assert.equal(covers('node --test test/a.test.mjs'), false, 'the build step is missing');
  assert.equal(covers('npm run build 2>&1 | tail -1 && node --test test/a.test.mjs'), false, 'a piped build hides its failure');
  assert.equal(covers('npm run build && node --test test/b.test.mjs'), false, 'not the selected test');
  assert.equal(covers('npm run build && npx vitest run test/a.test.mjs'), false, 'another runner');
  assert.equal(covers('cd /elsewhere && npm run build && node --test test/a.test.mjs'), false, 'another directory');
});

const hooks = { verifyScope: 'affected', affectedTestCommand: 'node --test {files}', stopVerify: 'auto', requireValidationOnStop: true };

async function project(t, slow = false) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-reuse-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, 'test'), { recursive: true });
  await mkdir(path.join(root, '.graphward/graph'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module', scripts: { test: 'node --test test/a.test.mjs' } }));
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 1;\n');
  await writeFile(path.join(root, 'test/a.test.mjs'), `import test from "node:test"; import { a } from "../src/a.js"; test("a", async () => { ${slow ? 'await new Promise(r => setTimeout(r, 1500)); ' : ''}if (a > 3) throw new Error("a"); });\n`);
  const node = (id, p) => ({ id, kind: 'module', label: id, path: p });
  await writeFile(path.join(root, '.graphward/graph/dependency-graph.json'), JSON.stringify({ nodes: [node('module:src/a', 'src/a.js'), node('module:test/a.test', 'test/a.test.mjs')], edges: [{ from: 'module:test/a.test', to: 'module:src/a', relation: 'imports' }] }));
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks }));
  git('init'); git('config', 'user.email', 't@t.co'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-m', 'base');
  return root;
}

const session = 'reuse';
const ran = (root, command, stdout) => runHook('post-tool-use', root, { session_id: session, cwd: root, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout, stderr: '', interrupted: false } }, 'claude-code');
const stop = async root => (await runHook('stop', root, { session_id: session, cwd: root }, 'claude-code')).stdout;

test('Stop reuses the agent passing run on the same bytes and runs nothing', async t => {
  const root = await project(t);
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 2;\n');
  await ran(root, 'node --test test/a.test.mjs 2>&1 | tail -4', '# tests 1\n# pass 1\n# fail 0\n');
  assert.equal(await stop(root), undefined, 'the turn ends');
  assert.equal((await readRecords(root)).length, 0, 'no test was run again');
  // A later edit makes the observed run stale: Stop runs the tests itself.
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 3;\n');
  assert.equal(await stop(root), undefined);
  assert.equal((await readRecords(root))[0]?.verdict, 'pass', 'Stop ran its own tests on the new bytes');
});

test('a failing or unrelated run is not reused', async t => {
  const root = await project(t);
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 2;\n');
  await ran(root, 'node --test test/a.test.mjs | tail -3', '# pass 0\n# fail 1\n');
  await ran(root, 'node --test test/other.test.mjs', '# pass 4\n# fail 0\n');
  assert.equal(await stop(root), undefined);
  assert.equal((await readRecords(root)).length, 1, 'Stop ran the affected tests itself');
});

test('the early run waits for quiet, then runs what Stop would; Stop then runs nothing', async t => {
  const root = await project(t);
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 2;\n');
  const early = runEarlyVerify(root, 300);
  await new Promise(resolve => setTimeout(resolve, 50));
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 3;\n');
  assert.equal(await early, 'superseded', 'an edit during the quiet period hands over to the next run');
  assert.equal(await runEarlyVerify(root, 10), 'ran');
  const [record] = await readRecords(root);
  assert.equal(record.origin, 'early');
  assert.equal(record.verdict, 'pass');
  assert.equal(await stop(root), undefined);
  assert.equal((await readRecords(root)).length, 1, 'Stop used the early record');
  assert.equal(await runEarlyVerify(root, 10), 'covered', 'nothing to do on covered bytes');
});

test('Stop waits for an early run on the same bytes instead of starting its own', { timeout: 30_000 }, async t => {
  const root = await project(t, true);
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 2;\n');
  const early = runEarlyVerify(root, 10);
  for (let i = 0; i < 100 && !(await runningVerification(root)); i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await runningVerification(root))?.origin, 'early');
  assert.equal(await stop(root), undefined, 'the early run passed while Stop waited');
  await early;
  assert.equal((await readRecords(root)).length, 1, 'one run only');
});
