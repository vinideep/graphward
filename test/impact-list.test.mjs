import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { impactList, impactLines, isCallerChange, isImpactQuestion } from '../dist/context/impact-list.js';
import { buildPromptContext } from '../dist/context/prompt-context.js';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();

/**
 * src/lib/freshness.ts defines computeFreshness and writeReport. a.ts and c.ts (through the
 * barrel) use computeFreshness; b.ts imports only writeReport; a test imports the built copy; a
 * fixture test only quotes an import inside a string.
 */
async function project(t, { inGit = true } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-impact-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    'src/lib/freshness.ts': 'export function computeFreshness() { return 1; }\nexport function writeReport() { return 2; }\n',
    'src/a.ts': 'import { computeFreshness } from "./lib/freshness.js";\nexport const a = () => computeFreshness();\n',
    'src/b.ts': 'import { writeReport } from "./lib/freshness.js";\nexport const b = () => writeReport();\n',
    'src/barrel.ts': 'export { computeFreshness } from "./lib/freshness.js";\n',
    'src/c.ts': '// uses the barrel\nimport { computeFreshness } from "./barrel.js";\nexport const c = () => computeFreshness();\n',
    'test/fresh.test.mjs': "import { computeFreshness } from '../dist/lib/freshness.js';\ncomputeFreshness();\n",
    'test/fixture.test.mjs': "const files = { 'src/x.ts': 'import { computeFreshness } from \"./freshness.js\";' };\n",
  };
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  const module = file => ({ id: `module:${file.replace(/\.[a-z]+$/, '')}`, kind: 'module', label: path.basename(file), path: file });
  const graph = {
    nodes: [...Object.keys(files).map(module),
      { id: 'symbol:src/lib/freshness#computeFreshness', kind: 'symbol', label: 'computeFreshness', path: 'src/lib/freshness', metadata: { line: 1, sourcePath: 'src/lib/freshness.ts' } },
      { id: 'symbol:src/lib/freshness#writeReport', kind: 'symbol', label: 'writeReport', path: 'src/lib/freshness', metadata: { line: 2, sourcePath: 'src/lib/freshness.ts' } }],
    edges: [
      ['src/a', 'imports'], ['src/b', 'imports'], ['src/barrel', 'imports'], ['test/fresh.test', 'imports'],
    ].map(([from, relation]) => ({ from: `module:${from}`, to: 'module:src/lib/freshness', relation, confidence: 'verified' }))
      .concat([{ from: 'module:src/c', to: 'module:src/barrel', relation: 'imports', confidence: 'verified' }]),
  };
  if (inGit) {
    git(root, 'init', '-q');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'snapshot');
    graph.commit = git(root, 'rev-parse', 'HEAD');
  }
  await mkdir(path.join(root, '.graphward/graph'), { recursive: true });
  await writeFile(path.join(root, '.graphward/graph/dependency-graph.json'), JSON.stringify(graph));
  return { root, graph };
}

test('impact questions are recognised; change requests and how-questions are not', () => {
  for (const prompt of [
    'I want to change the signature of computeFreshness. Before I do, tell me exactly which files would be affected. Do not modify any files.',
    'Who calls runVerification?',
    'List every file in this project that imports from lib/honeypot.ts.',
    'What would break if I rename `loadConfig`?',
    'What is the blast radius of changing the graph schema?',
  ]) assert.equal(isImpactQuestion(prompt), true, prompt);
  for (const prompt of [
    'Fix the off-by-one in nativeScopedSearch when the query is empty',
    'Add a --json flag to gw verify. Do not change the existing text output.',
    'How does the freshness report decide a document is stale?',
  ]) assert.equal(isImpactQuestion(prompt), false, prompt);
});

test('a symbol\'s list has every importer that uses it, through re-exports, and nothing that only shares the module', async t => {
  const { root, graph } = await project(t);
  const list = await impactList(root, 'Which files would be affected if I change computeFreshness?', graph);
  assert.deepEqual(list.users.map(user => `${user.path}:${user.line}`), ['src/a.ts:1', 'src/barrel.ts:1', 'src/c.ts:2', 'test/fresh.test.mjs:1']);
  assert.equal(list.checkedChanges, true);
  const text = impactLines(list).join('\n');
  assert.match(text, /Source \(3\): src\/a\.ts:1, src\/barrel\.ts:1, src\/c\.ts:2/);
  assert.match(text, /Tests \(1\): test\/fresh\.test\.mjs:1/);
  assert.match(text, /complete for direct imports and calls/);
  assert.doesNotMatch(text, /more|not shown/);
  // The fixture quotes the name in a string: listed apart, so a grep for the name holds no surprise.
  assert.deepEqual(list.mentions, ['test/fixture.test.mjs']);
  assert.match(text, /Name it without importing \(comments, strings, test fixtures; not affected\): test\/fixture\.test\.mjs$/m);
});

test('files changed since the graph was built are re-checked: new importers join, dropped ones leave', async t => {
  const { root, graph } = await project(t);
  await writeFile(path.join(root, 'src/d.ts'), 'import {\n  computeFreshness,\n} from "./lib/freshness";\nexport const d = computeFreshness;\n');
  await writeFile(path.join(root, 'src/a.ts'), 'export const a = () => 0; // computeFreshness was here\n');
  const list = await impactList(root, 'Who calls computeFreshness?', graph);
  assert.deepEqual(list.users.map(user => user.path), ['src/barrel.ts', 'src/c.ts', 'src/d.ts', 'test/fresh.test.mjs']);
});

test('a named file lists its direct importers; without a way to see changes the list is not called complete', async t => {
  const { root, graph } = await project(t, { inGit: false });
  const list = await impactList(root, 'List every file that imports from src/lib/freshness.ts. Do not modify any files.', graph);
  assert.deepEqual(list.users.map(user => user.path), ['src/a.ts', 'src/b.ts', 'src/barrel.ts', 'test/fresh.test.mjs']);
  assert.equal(list.checkedChanges, false);
  assert.equal(list.mentions, undefined);
  assert.doesNotMatch(impactLines(list).join('\n'), /complete/);
});

test('the prompt pack answers an impact question from the graph and other questions as before', async t => {
  const { root } = await project(t);
  const impact = await buildPromptContext(root, 'I want to change computeFreshness. Tell me which files would be affected. Do not modify any files.');
  assert.equal(impact.provider, 'graph');
  assert.match(impact.text, /src\/lib\/freshness\.ts:1-\d+ — export function computeFreshness\(\) \{ return 1; \} \(named in the request\)/);
  assert.match(impact.text, /Every file that imports or calls computeFreshness \(defined in src\/lib\/freshness\.ts\)/);
  assert.doesNotMatch(impact.text, /Direct importers|Tests importing these files/);
  const other = await buildPromptContext(root, 'Make computeFreshness return two when the report is empty');
  assert.notEqual(other?.provider, 'graph');
  await unlink(path.join(root, '.graphward/graph/dependency-graph.json'));
  assert.notEqual((await buildPromptContext(root, 'Who calls computeFreshness in this project?'))?.provider, 'graph');
});

/** The graph comes from the real builder: a hand-written one hid that it records a re-export as a plain import. */
async function builtProject(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-sites-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    'package.json': JSON.stringify({ name: 'shop', type: 'module' }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { outDir: 'dist', rootDir: 'src', module: 'NodeNext', moduleResolution: 'NodeNext', target: 'ES2022' }, include: ['src'] }),
    'src/orders/progress.ts': 'export async function openOrder(root: string) {\n  return root;\n}\n',
    'src/orders/index.ts': 'export { openOrder } from "./progress.js";\nexport const other = 1;\n',
    'src/api.ts': 'import { openOrder } from "./orders/index.js";\nexport { openOrder as openOrderFromApi };\n',
    'src/cli.ts': 'export async function main(root: string) {\n  const orders = await import("./orders/index.js");\n  if (await orders.openOrder(root)) return 1;\n  return orders.openOrder(root + "/x");\n}\n',
    'src/job.ts': 'import { openOrderFromApi } from "./api.js";\nexport const job = () => openOrderFromApi("job");\n',
    'src/unrelated.ts': 'import { other } from "./orders/index.js";\nexport const x = other; // openOrder is not used here\n',
    'src/local.ts': 'export function run() {\n  const openOrder = () => 0;\n  return openOrder();\n}\n',
  };
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'snapshot');
  const { buildGraph } = await import('../dist/graph/index.js');
  await buildGraph(root, { write: true });
  return root;
}

test('callers reached through a re-export, a renamed re-export and a dynamic import are all found', async t => {
  const root = await builtProject(t);
  const graph = JSON.parse(await readFile(path.join(root, '.graphward/graph/dependency-graph.json'), 'utf8'));
  const list = await impactList(root, 'Which files would be affected if I change openOrder in src/orders/progress.ts?', graph);
  assert.deepEqual(list.users.map(user => user.path), ['src/api.ts', 'src/cli.ts', 'src/job.ts', 'src/orders/index.ts']);
  assert.deepEqual(list.mentions, ['src/unrelated.ts']);
  // Its own function of the same name is neither a user nor called "not affected".
  assert.deepEqual(list.unlinked, ['src/local.ts']);
  assert.match(impactLines(list).join('\n'), /Name it in code, but no import leads there .*: src\/local\.ts/);

  const { whoCalls } = await import('../dist/graph/index.js');
  const who = await whoCalls(root, 'openOrder');
  const covered = [...who.callers.map(caller => caller.path), ...(who.alsoUsedIn ?? []).map(use => use.split(':')[0])];
  assert.ok(covered.includes('src/cli.ts'), JSON.stringify(who));
});

test('a change to every caller gets every line that uses the symbol', async t => {
  for (const change of ['Update every caller of openOrder to pass an object.', 'Rename openOrder to startOrder.', 'Make openOrder async and fix all its call sites.']) assert.equal(isCallerChange(change), true, change);
  for (const other of ['Make openOrder return early when the root is empty.', 'Who calls openOrder?', 'Fix the rename dialog.', 'Update the readme for all users.']) assert.equal(isCallerChange(other), false, other);

  const root = await builtProject(t);
  const pack = await buildPromptContext(root, 'Change openOrder in src/orders/progress.ts to take an options object and update every caller.');
  assert.equal(pack.provider, 'graph');
  assert.match(pack.text, /Every line that defines, imports or uses openOrder: \d+ in 5 file\(s\)/);
  assert.match(pack.text, /- src\/cli\.ts\n  3: if \(await orders\.openOrder\(root\)\) return 1;\n  4: return orders\.openOrder\(root \+ "\/x"\);/);
  assert.match(pack.text, /- src\/job\.ts\n  1: import \{ openOrderFromApi \}/, 'a use under the re-exported name');
  assert.match(pack.text, /not a use: src\/unrelated\.ts/);
});
