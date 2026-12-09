/**
 * Multi-repository workspaces: an umbrella folder holding a Python backend and a TypeScript
 * frontend produced ~700 false "calls" edges in a real project, because a globally unique name
 * (Python `Field`) resolved to the only same-named definition anywhere (a TypeScript `Field`).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildGraph } from '../dist/graph/index.js';
import { resolvePendingCalls, languageFamily } from '../dist/graph/parsers/symbols.js';
import { resolveHookProjectRoot } from '../dist/hooks/index.js';

test('language families group extensions that can call each other', () => {
  assert.equal(languageFamily('a/b.ts'), languageFamily('c.mjs'));
  assert.equal(languageFamily('x.py:12'), 'py');
  assert.notEqual(languageFamily('x.py'), languageFamily('y.tsx'));
  assert.equal(languageFamily('Makefile'), undefined);
});

test('fallback call resolution never crosses language families', () => {
  const table = new Map([['Field', ['symbol:web/form#Field']], ['helper', ['symbol:api/util#helper', 'symbol:web/util#helper']]]);
  const sources = new Map([['symbol:web/form#Field', 'web/form.tsx'], ['symbol:api/util#helper', 'api/util.py'], ['symbol:web/util#helper', 'web/util.ts'], ['symbol:api/models#Model', 'api/models.py']]);
  const pending = [
    { from: 'symbol:api/models#Model', calleeName: 'Field', evidence: 'api/models.py:3' },
    { from: 'symbol:api/models#Model', calleeName: 'helper', evidence: 'api/models.py:4' },
  ];
  const edges = resolvePendingCalls(pending, table, undefined, sources);
  assert.deepEqual(edges.map(edge => edge.to), ['symbol:api/util#helper'], 'only the same-language candidate may bind');
});

test('a mixed Python/TypeScript workspace graph has no cross-language call edges', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-multi-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    'backend/models.py': 'def build():\n    return Field()\n\ndef discard():\n    return 1\n',
    'frontend/src/form.ts': 'export function Field() { return 1; }\nexport function use() { return discard(); }\n',
    'frontend/src/set.ts': 'export function discard() { return 2; }\n',
  };
  for (const [rel, content] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, rel)), { recursive: true }); await writeFile(path.join(root, rel), content); }
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' } }));
  await buildGraph(root, { write: true, providerEvidence: false });
  const graph = JSON.parse(await readFile(path.join(root, '.graphward/graph/dependency-graph.json'), 'utf8'));
  const top = id => id.replace(/^symbol:/, '').split('/')[0];
  const crossing = graph.edges.filter(edge => edge.relation === 'calls' && top(edge.from) !== top(edge.to));
  assert.deepEqual(crossing, []);
});

test('a hook cwd inside .graphward resolves to the owning project, not a nested state root', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-hookroot-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, '.graphward/telemetry'), { recursive: true });
  await writeFile(path.join(root, '.graphward/gw.config.json'), '{}');
  assert.equal(resolveHookProjectRoot(path.join(root, '.graphward')), root);
  assert.equal(resolveHookProjectRoot(path.join(root, '.graphward/telemetry')), root);
});

test('a source module imported by a test is not tagged as a test', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-istest-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src'), { recursive: true }); await mkdir(path.join(root, 'test'), { recursive: true });
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' } }));
  await writeFile(path.join(root, 'test/a.test.mjs'), 'import { a } from "../src/a.js";\n');
  await writeFile(path.join(root, 'src/a.ts'), 'export const a = 1;\n');
  await buildGraph(root, { write: true, providerEvidence: false });
  const graph = JSON.parse(await readFile(path.join(root, '.graphward/graph/dependency-graph.json'), 'utf8'));
  assert.equal(graph.nodes.find(node => node.path === 'src/a.ts')?.metadata.isTest, undefined);
  assert.equal(graph.nodes.find(node => node.path === 'test/a.test.mjs')?.metadata.isTest, true);
});

test('the shared-policy hasher returns exactly what per-file hashing returns', async () => {
  const { hashSourceFile, sourceHasher } = await import('../dist/evidence/index.js');
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const hash = sourceHasher(root);
  for (const file of ['package.json', 'src/graph/index.ts', 'src/freshness/index.ts', '.env', 'dist/cli/index.js', 'missing/file.ts']) {
    assert.equal(await hash(file), await hashSourceFile(root, file), file);
  }
});
