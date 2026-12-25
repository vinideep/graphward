/**
 * Affected-scope verification (hooks.verifyScope = "affected") and the graph mapping it
 * depends on. The 2026-11 benchmark showed forced full-suite verification dominated agent
 * cost; these tests pin when a narrowed run may stand in for the suite and when it may not.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { selectAffectedTests } from '../dist/verify/impact.js';
import { runVerification, coverageFor, affectedTestCommand, outputTail } from '../dist/verify/index.js';
import { buildGraph } from '../dist/graph/index.js';
import { defaultConfigFile } from '../dist/hooks/index.js';

const node = (id, p) => ({ id, kind: 'module', label: id, path: p });
const edge = (from, to, relation = 'imports') => ({ from, to, relation });
const graph = {
  nodes: [node('module:src/a', 'src/a.js'), node('module:src/b', 'src/b.js'), node('module:src/hub', 'src/hub.js'), node('module:src/c', 'src/c.js'),
    node('module:test/a.test', 'test/a.test.mjs'), node('module:test/b.test', 'test/b.test.mjs'), node('module:test/hub.test', 'test/hub.test.mjs')],
  edges: [edge('module:test/a.test', 'module:src/a'), edge('module:test/b.test', 'module:src/b'), edge('module:src/hub', 'module:src/a'), edge('module:test/hub.test', 'module:src/hub'), edge('module:test/b.test', 'module:src/c', 'imports-type')],
};

test('a failing run records which tests failed, after the output tail', () => {
  // Reports show only the last lines of output; for a 400-test run that is the "# fail 1" summary,
  // so a flaky failure could not be identified afterwards.
  const passing = Array.from({ length: 200 }, (_, i) => `ok ${i + 2} - passing test ${i}\n  ---\n  duration_ms: 1\n  ...`).join('\n');
  const output = `# Subtest: stop blocks once\nnot ok 1 - stop blocks once\n  ---\n  duration_ms: 12\n  location: 'test/stop-loop.test.mjs:40:1'\n  failureType: 'testCodeFailure'\n  error: 'Expected values to be strictly equal: 1 !== 2'\n  ...\n${passing}\n# tests 201\n# pass 200\n# fail 1\n`;
  const tail = outputTail(output, 1);
  assert.match(tail, /# fail 1\nFailing tests:\n- stop blocks once\n    error: 'Expected values to be strictly equal: 1 !== 2'$/);
  assert.equal(outputTail('# pass 3\n', 0), '# pass 3\n', 'a passing run keeps only the tail');
  const block = "not ok 4 - adds\n  ---\n  duration_ms: 3\n  type: 'test'\n  error: |-\n    Expected values to be strictly equal:\n    \n    1 !== 2\n    \n  code: 'ERR_ASSERTION'\n  ...\n1..4\n";
  assert.match(outputTail(block, 1), /- adds\n    error: Expected values to be strictly equal: 1 !== 2$/m, 'a multi-line TAP message is kept, not cut at "|-"');
});

test('selection follows runtime imports up to the depth limit', () => {
  assert.deepEqual(selectAffectedTests(['src/a.js'], graph, { maxDepth: 1 }).tests, ['test/a.test.mjs']);
  assert.deepEqual(selectAffectedTests(['src/a.js'], graph, { maxDepth: 2 }).tests, ['test/a.test.mjs', 'test/hub.test.mjs']);
});

test('type-only edges, docs, configuration and self-changed tests are classified explicitly', () => {
  const selection = selectAffectedTests(['src/c.js', 'README.md', 'package.json', 'test/b.test.mjs'], graph);
  assert.deepEqual(selection.unmapped, ['src/c.js'], 'a type-only importer is not a runtime test');
  assert.deepEqual(selection.global, ['package.json']);
  assert.deepEqual(selection.tests, ['test/b.test.mjs'], 'a changed test runs itself; docs need no tests');
});

async function project(t, hooks) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-affected-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, 'test'), { recursive: true });
  await mkdir(path.join(root, '.graphward/graph'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module', scripts: { test: 'node --test test/a.test.mjs test/b.test.mjs test/hub.test.mjs' } }));
  for (const name of ['a', 'b', 'hub', 'c']) await writeFile(path.join(root, `src/${name}.js`), `export const ${name} = 1;\n`);
  await writeFile(path.join(root, 'test/a.test.mjs'), 'import test from "node:test"; import { a } from "../src/a.js"; test("a", () => { if (a !== 1 && a !== 2) throw new Error("a"); });\n');
  await writeFile(path.join(root, 'test/hub.test.mjs'), 'import test from "node:test"; test("hub", () => {});\n');
  // Deliberately failing: if the narrowed run included it, verification would fail.
  await writeFile(path.join(root, 'test/b.test.mjs'), 'import test from "node:test"; test("b is broken", () => { throw new Error("b must not run for an a-only change"); });\n');
  await writeFile(path.join(root, '.graphward/graph/dependency-graph.json'), JSON.stringify(graph));
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks }));
  git('init'); git('config', 'user.email', 't@t.co'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-m', 'base');
  return root;
}

test('an affected run executes only the selected tests and satisfies the Stop coverage check', async t => {
  const root = await project(t, { verifyScope: 'affected', affectedTestCommand: 'node --test {files}' });
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 2;\n');
  const { record } = await runVerification(root, { affected: true });
  assert.equal(record.verdict, 'pass', record.commands.map(c => c.outputTail).join('\n'));
  assert.equal(record.mode, 'impact');
  assert.deepEqual(record.affectedSelection.tests, ['test/a.test.mjs', 'test/hub.test.mjs']);
  assert.equal(record.requiredChecksSatisfied, true);
  assert.match(record.commands[0].command, /^node --test (['"])test\/a\.test\.mjs\1 (['"])test\/hub\.test\.mjs\2$/);
  assert.equal((await coverageFor(root, ['src/a.js'])).covered, true);
});

test('a changed source file with no mapped test forces the full baseline', async t => {
  const root = await project(t, { verifyScope: 'affected', affectedTestCommand: 'node --test {files}' });
  await writeFile(path.join(root, 'src/c.js'), 'export const c = 2;\n');
  const { record } = await runVerification(root, { affected: true });
  assert.equal(record.mode, 'baseline');
  assert.match(record.selectionReason, /no mapped tests for src\/c\.js/);
  assert.equal(record.commands[0].command, 'npm test');
  assert.equal(record.verdict, 'fail', 'the full suite ran, including the broken unrelated test');
});

test('a manifest change forces the full baseline', async t => {
  const root = await project(t, { verifyScope: 'affected', affectedTestCommand: 'node --test {files}' });
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 2;\n');
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')); pkg.description = 'changed';
  await writeFile(path.join(root, 'package.json'), JSON.stringify(pkg));
  const { record } = await runVerification(root, { affected: true });
  assert.equal(record.mode, 'baseline');
  assert.match(record.selectionReason, /can affect every test: package\.json/);
});

test('without the affected option (or with --full) verification is the unchanged full baseline', async t => {
  const root = await project(t, { verifyScope: 'affected', affectedTestCommand: 'node --test {files}' });
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 2;\n');
  const { record } = await runVerification(root);
  assert.equal(record.mode, 'baseline');
  assert.equal(record.affectedSelection, undefined);
});

test('affected test commands are detected for plain runners and refused for composite scripts', async t => {
  const root = await project(t, {});
  assert.equal(await affectedTestCommand(root), 'node --test {files}');
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'npm run build && node scripts/run.mjs' } }));
  assert.equal(await affectedTestCommand(root), undefined);
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' } }));
  assert.equal(await affectedTestCommand(root), 'npx vitest run {files}');
});

test('new installs seed verifyScope = affected', () => {
  assert.equal(JSON.parse(defaultConfigFile()).hooks.verifyScope, 'affected');
});

test('tests importing compiled build output are linked to their TypeScript source', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-distmap-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src/lib'), { recursive: true });
  await mkdir(path.join(root, 'dist/lib'), { recursive: true });
  await mkdir(path.join(root, 'test'), { recursive: true });
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' } }));
  await writeFile(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { outDir: 'dist', rootDir: 'src', module: 'NodeNext', moduleResolution: 'NodeNext', declaration: true }, include: ['src'] }));
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'distmap', type: 'module' }));
  await writeFile(path.join(root, 'src/lib/math.ts'), 'export const add = (a: number, b: number) => a + b;\n');
  await writeFile(path.join(root, 'dist/lib/math.js'), 'export const add = (a, b) => a + b;\n');
  await writeFile(path.join(root, 'dist/lib/math.d.ts'), 'export declare const add: (a: number, b: number) => number;\n');
  await writeFile(path.join(root, 'test/math.test.mjs'), 'import { add } from "../dist/lib/math.js";\nexport const ok = add(1, 2) === 3;\n');
  const built = await buildGraph(root, { providerEvidence: false });
  const g = built.graph ?? JSON.parse(await readFile(path.join(root, '.graphward/graph/dependency-graph.json'), 'utf8'));
  assert.ok(g.edges.some(e => e.relation === 'imports' && /test\/math\.test/.test(e.from) && e.to === 'module:src/lib/math'), JSON.stringify(g.edges.filter(e => /math\.test/.test(e.from))));
  assert.deepEqual(selectAffectedTests(['src/lib/math.ts'], g).tests, ['test/math.test.mjs']);
});

test('changed files the project policy excludes are reported, not forced into a full run', async t => {
  const root = await project(t, { verifyScope: 'affected', affectedTestCommand: 'node --test {files}' });
  await writeFile(path.join(root, '.gwignore'), 'scripts/\n');
  await mkdir(path.join(root, 'scripts'), { recursive: true });
  await writeFile(path.join(root, 'scripts/tool.mjs'), 'export const tool = 1;\n');
  execFileSync('git', ['add', '-A'], { cwd: root }); execFileSync('git', ['-c', 'user.email=t@t.co', '-c', 'user.name=t', 'commit', '-qm', 'policy'], { cwd: root });
  await writeFile(path.join(root, 'scripts/tool.mjs'), 'export const tool = 2;\n');
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 2;\n');
  const { record } = await runVerification(root, { affected: true });
  assert.equal(record.mode, 'impact', record.selectionReason);
  assert.deepEqual(record.affectedSelection.excluded, ['scripts/tool.mjs']);
  assert.match(record.selectionReason, /outside GraphWard's project policy/);
  assert.equal(record.verdict, 'pass');
});

// --- Stop hook runs affected verification itself (hooks.stopVerify = "auto") -------------
const { runHook, claudeCodeHookSettings, antigravityHookSettings, STOP_HOOK_TIMEOUT_SECONDS } = await import('../dist/hooks/index.js');
const { readRecords } = await import('../dist/verify/index.js');
const autoHooks = { verifyScope: 'affected', affectedTestCommand: 'node --test {files}', stopVerify: 'auto', requireValidationOnStop: true };
const stop = async (root, host = 'claude-code') => (await runHook('stop', root, { session_id: 'stop-auto' }, host)).stdout;

test('Stop runs the affected tests itself and allows completion when they pass', async t => {
  const root = await project(t, autoHooks);
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 2;\n');
  assert.equal(await stop(root), undefined, 'a passing in-hook run allows Stop silently');
  const [record] = await readRecords(root);
  assert.equal(record.verdict, 'pass');
  assert.deepEqual(record.affectedSelection.tests, ['test/a.test.mjs'], 'Stop runs the direct tests; the wider ones run in the background');
  assert.equal(record.affectedSelection.maxDepth, 1);
  assert.equal(record.provenance, 'agent');
});

test('the wider selection runs in the background and its failure is reported once', { timeout: 60_000 }, async t => {
  const root = await project(t, autoHooks);
  await writeFile(path.join(root, 'test/hub.test.mjs'), 'import test from "node:test"; import { a } from "../src/a.js"; test("hub", () => { if (a === 2) throw new Error("hub breaks on a=2"); });\n');
  execFileSync('git', ['commit', '-qam', 'hub test'], { cwd: root });
  process.env.GRAPHWARD_BACKGROUND_VERIFY = '1';
  t.after(() => { delete process.env.GRAPHWARD_BACKGROUND_VERIFY; });
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 2;\n');
  assert.equal(await stop(root), undefined, 'the direct test passes, so the turn ends');
  let background;
  for (let i = 0; i < 100 && !background; i++) {
    background = (await readRecords(root)).find(record => record.origin === 'background');
    if (!background) await new Promise(resolve => setTimeout(resolve, 300));
  }
  assert.ok(background, 'a background run wrote its record');
  assert.equal(background.verdict, 'fail');
  assert.deepEqual(background.affectedSelection.tests, ['test/a.test.mjs', 'test/hub.test.mjs']);
  const prompt = async () => (await runHook('user-prompt-submit', root, { session_id: 'next', cwd: root, prompt: 'continue' }, 'claude-code')).stdout ?? '';
  assert.match(await prompt(), /wider affected tests.*FAILED/s);
  assert.doesNotMatch(await prompt(), /FAILED/, 'reported once');
});

/** A module twelve test files import, and one deeper module only `cli.test` reaches. */
async function hubProject(t, hooks) {
  const root = await project(t, hooks);
  const module = (id, p) => ({ id: `module:${id}`, kind: 'module', label: id, path: p });
  const imports = (from, to) => ({ from: `module:${from}`, to: `module:${to}`, relation: 'imports' });
  const nodes = [module('src/store', 'src/store.js'), module('src/cli', 'src/cli.js'), module('src/main', 'src/main.js')];
  const edges = [imports('src/cli', 'src/store'), imports('src/main', 'src/cli'), imports('test/cli', 'src/main')];
  await writeFile(path.join(root, 'src/store.js'), 'export function loadOrders() {\n  return [1];\n}\nexport function saveOrder() {\n  return true;\n}\n');
  await writeFile(path.join(root, 'src/cli.js'), 'import { loadOrders } from "./store.js";\nexport const listOrders = () => loadOrders();\n');
  await writeFile(path.join(root, 'src/main.js'), 'export { listOrders } from "./cli.js";\n');
  const body = (name, extra = '') => `import test from "node:test"; import * as store from "../src/store.js"; test("${name}", () => { ${extra} });\n`;
  for (let i = 1; i <= 12; i++) await writeFile(path.join(root, `test/t${i}.test.mjs`), body(`t${i}`, i === 7 || i === 9 ? 'if (!store.loadOrders) throw new Error("gone");' : ''));
  for (let i = 1; i <= 12; i++) { nodes.push(module(`test/t${i}`, `test/t${i}.test.mjs`)); edges.push(imports(`test/t${i}`, 'src/store')); }
  await writeFile(path.join(root, 'test/cli.test.mjs'), 'import test from "node:test"; import { listOrders } from "../src/main.js"; test("cli", () => { if (listOrders().length !== 1) throw new Error("cli"); });\n');
  nodes.push(module('test/cli', 'test/cli.test.mjs'));
  await writeFile(path.join(root, '.graphward/graph/dependency-graph.json'), JSON.stringify({ ...graph, nodes, edges }));
  execFileSync('git', ['add', '-A'], { cwd: root }); execFileSync('git', ['commit', '-qm', 'hub'], { cwd: root });
  return root;
}

test('of many affected tests, Stop runs the ones that name the change and at least one per changed file', async t => {
  const root = await hubProject(t, autoHooks);
  await writeFile(path.join(root, 'src/store.js'), 'export function loadOrders(limit = 10) {\n  return [1].slice(0, limit);\n}\nexport function saveOrder() {\n  return true;\n}\n');
  const { planAffectedRun } = await import('../dist/verify/index.js');
  const plan = await planAffectedRun(root, ['npm test'], ['src/store.js'], 1, true);
  assert.equal(plan.ok, true, plan.reason);
  assert.deepEqual(plan.selection.tests, ['test/t7.test.mjs', 'test/t9.test.mjs'], 'the two tests that name loadOrders');
  assert.equal(plan.selection.focusedFrom, 12);
  assert.match(plan.reason, /2 test file\(s\) closest to the change, of 12/);
  assert.equal((await planAffectedRun(root, ['npm test'], ['src/store.js'], 1)).selection.tests.length, 12, 'gw verify and the background run take them all');

  // Stop itself: src/cli.js has no test within one import, and still gets the one that reaches it.
  await writeFile(path.join(root, 'src/cli.js'), 'import { loadOrders } from "./store.js";\nexport const listOrders = () => loadOrders(5);\n');
  assert.equal(await stop(root), undefined);
  const [record] = await readRecords(root);
  assert.equal(record.verdict, 'pass');
  assert.deepEqual(record.affectedSelection.tests, ['test/cli.test.mjs', 'test/t7.test.mjs', 'test/t9.test.mjs']);
  assert.ok(Object.values(record.affectedSelection.perFile).every(tests => tests.length), 'every changed file is tested');
});

test('a change no test names still gets a test; stopTestDepth at the full depth runs them all', async t => {
  const root = await hubProject(t, { ...autoHooks, affectedTestDepth: 1, stopTestDepth: 1 });
  await writeFile(path.join(root, 'src/store.js'), 'export function loadOrders() {\n  return [1];\n}\nexport function saveOrder() {\n  return 1 === 1;\n}\n');
  const { planAffectedRun } = await import('../dist/verify/index.js');
  assert.equal((await planAffectedRun(root, ['npm test'], ['src/store.js'], 1, true)).selection.tests.length, 1);
  assert.equal(await stop(root), undefined);
  assert.equal((await readRecords(root))[0].affectedSelection.tests.length, 12);
});

test('a changed file with no direct test is fully tested at Stop', async t => {
  const root = await project(t, autoHooks);
  await writeFile(path.join(root, 'src/hub.js'), 'export const hub = 2;\n');
  assert.equal(await stop(root), undefined);
  const [record] = await readRecords(root);
  assert.deepEqual(record.affectedSelection.tests, ['test/hub.test.mjs']);
});

test('Antigravity Stop also runs the affected tests itself, so the agent never runs or polls gw verify', async t => {
  for (const host of ['antigravity', 'antigravity-cli']) {
    const root = await project(t, autoHooks);
    await writeFile(path.join(root, 'src/a.js'), 'export const a = 2;\n');
    assert.equal(await stop(root, host), '{}', `${host}: a passing in-hook run allows Stop (Antigravity's allow is {})`);
    assert.equal((await readRecords(root))[0].verdict, 'pass');
  }
  const failing = await project(t, autoHooks);
  await writeFile(path.join(failing, 'src/a.js'), 'export const a = 3;\n');
  const message = await stop(failing, 'antigravity');
  assert.match(message, /GraphWard ran the affected tests for your change/);
  assert.doesNotMatch(message, /Run `.*verify/, 'no instruction to run verify itself');
});

test('a failing in-hook run blocks with the failure and is not re-run for unchanged bytes', async t => {
  const root = await project(t, autoHooks);
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 3;\n'); // test/a.test.mjs accepts only 1 or 2
  const first = await stop(root);
  assert.match(first, /GraphWard ran the affected tests for your change \(1 test file\(s\)\) and they failed/);
  assert.match(first, /re-runs the affected tests itself/);
  const runs = (await readRecords(root)).length;
  const second = await stop(root);
  assert.match(second, /unchanged since the last run, so not re-run/);
  assert.equal((await readRecords(root)).length, runs, 'no second execution');
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 2;\n');
  assert.equal(await stop(root), undefined, 'after the fix, Stop re-verifies and allows');
});

test('a timed-out in-hook run ends the turn as not verified, never as a failure, also when reused', { timeout: 60_000 }, async t => {
  const root = await project(t, { ...autoHooks, stopVerifyTimeoutMs: 1_500 });
  await writeFile(path.join(root, 'src/a.js'), 'await new Promise(resolve => setTimeout(resolve, 30_000));\nexport const a = 2;\n');
  const first = await stop(root);
  assert.match(first, /not verified in this turn.*did not finish within the 2 s Stop budget/s);
  assert.doesNotMatch(first, /"decision":\s*"block"|and they (timed out|failed)/, 'a timeout is not a failure');
  const runs = (await readRecords(root)).length;
  assert.equal(await stop(root), undefined, 'the same gap is said once per session');
  const other = (await runHook('stop', root, { session_id: 'another' })).stdout;
  assert.match(other, /not verified in this turn.*Unchanged since that run, so not re-run/s);
  assert.doesNotMatch(other, /"decision":\s*"block"/, 'the reused timed-out record does not block either');
  assert.equal((await readRecords(root)).length, runs, 'no second execution');
});

test('a pre-existing project-wide lint failure does not block Stop once the affected tests pass', async t => {
  const root = await project(t, { ...autoHooks, verifyCommands: ['npm run lint', 'npm test'] });
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  pkg.scripts.lint = 'node -e "console.error(\'legacy.js: 1 problem\'); process.exit(1)"';
  await writeFile(path.join(root, 'package.json'), JSON.stringify(pkg));
  execFileSync('git', ['commit', '-qam', 'lint debt'], { cwd: root });
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 2;\n');
  const message = await stop(root);
  assert.match(message, /not verified in this turn.*affected tests passed, but `npm run lint` failed/s);
  assert.doesNotMatch(message, /"decision":\s*"block"/);
  const [record] = await readRecords(root);
  assert.ok(record.commands.findIndex(run => run.command === 'npm run lint') > record.commands.findIndex(run => /--test/.test(run.command)), 'tests run before lint');
  // A failing affected test still blocks, even with lint failing too.
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 3;\n');
  assert.match(await stop(root), /GraphWard ran the affected tests for your change .* and they failed/);
});

test('a change that needs the full suite falls back to instructing the agent, never running it in-hook', async t => {
  const root = await project(t, autoHooks);
  await writeFile(path.join(root, 'src/c.js'), 'export const c = 2;\n');
  const message = await stop(root);
  assert.match(message, /not verified in this turn/, 'reported, not blocked, by default');
  assert.match(message, /could not verify this change with affected tests \(no mapped tests for src\/c\.js\)/);
  assert.equal((await readRecords(root)).length, 0, 'the full suite was not run inside the hook');
  const strict = await project(t, { ...autoHooks, stopBlockUnverified: true });
  await writeFile(path.join(strict, 'src/c.js'), 'export const c = 2;\n');
  assert.match(await stop(strict), /Do not poll it or start it again/);
  assert.equal((await readRecords(strict)).length, 0);
});

test('without stopVerify=auto, or on hosts with short hook limits, Stop only instructs', async t => {
  const root = await project(t, { ...autoHooks, stopVerify: undefined });
  await writeFile(path.join(root, 'src/a.js'), 'export const a = 2;\n');
  assert.match(await stop(root), /no passing verification record/);
  assert.equal((await readRecords(root)).length, 0);
  const codex = await project(t, autoHooks);
  await writeFile(path.join(codex, 'src/a.js'), 'export const a = 2;\n');
  assert.ok(await stop(codex, 'codex'));
  assert.equal((await readRecords(codex)).length, 0);
});

test('the Claude Code and Antigravity Stop hooks are rendered with a timeout above the in-hook budget', () => {
  const settings = JSON.parse(claudeCodeHookSettings());
  assert.equal(settings.hooks.Stop[0].hooks[0].timeout, STOP_HOOK_TIMEOUT_SECONDS);
  assert.ok(STOP_HOOK_TIMEOUT_SECONDS * 1000 > 240_000);
  assert.equal(JSON.parse(defaultConfigFile()).hooks.stopVerify, 'auto');
  const antigravity = JSON.parse(antigravityHookSettings('antigravity')).graphward;
  assert.equal(antigravity.Stop[0].timeout, STOP_HOOK_TIMEOUT_SECONDS, 'Antigravity Stop has room for the in-hook run');
  assert.equal(antigravity.PreToolUse[0].hooks[0].timeout, 30, 'tool hooks keep the short limit');
});

test('a stale graph without test links is rebuilt once before a change is declared unmapped', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-stalegraph-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ['src/lib', 'dist/lib', 'test', '.graphward/graph']) await mkdir(path.join(root, dir), { recursive: true });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { verifyScope: 'affected', affectedTestCommand: 'node --test {files}' } }));
  await writeFile(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { outDir: 'dist', rootDir: 'src', module: 'NodeNext', moduleResolution: 'NodeNext' }, include: ['src'] }));
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'stale', type: 'module', scripts: { test: 'node --test test/math.test.mjs' } }));
  await writeFile(path.join(root, 'src/lib/math.ts'), 'export const add = (a: number, b: number) => a + b;\n');
  await writeFile(path.join(root, 'dist/lib/math.js'), 'export const add = (a, b) => a + b;\n');
  await writeFile(path.join(root, 'dist/lib/math.d.ts'), 'export declare const add: (a: number, b: number) => number;\n');
  await writeFile(path.join(root, 'test/math.test.mjs'), 'import test from "node:test"; import { add } from "../dist/lib/math.js"; test("add", () => { if (add(1, 2) !== 3) throw new Error("add"); });\n');
  // What an older GraphWard build wrote: the test points at excluded build output, not at src.
  await writeFile(path.join(root, '.graphward/graph/dependency-graph.json'), JSON.stringify({ nodes: [node('module:src/lib/math', 'src/lib/math.ts'), node('module:test/math.test', 'test/math.test.mjs')], edges: [edge('module:test/math.test', 'external:dist/lib/math.d.ts')] }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init'); git('config', 'user.email', 't@t.co'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-m', 'base');
  await writeFile(path.join(root, 'src/lib/math.ts'), 'export const add = (a: number, b: number): number => a + b;\n');
  const { planAffectedRun } = await import('../dist/verify/index.js');
  const plan = await planAffectedRun(root, ['npm test'], ['src/lib/math.ts']);
  assert.equal(plan.ok, true, plan.reason);
  assert.deepEqual(plan.selection.tests, ['test/math.test.mjs']);
});
