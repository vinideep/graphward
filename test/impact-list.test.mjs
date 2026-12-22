import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { impactList, impactLines, isImpactQuestion } from '../dist/context/impact-list.js';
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
      ['src/a', 'imports'], ['src/b', 'imports'], ['src/barrel', 're_exports'], ['test/fresh.test', 'imports'],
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
