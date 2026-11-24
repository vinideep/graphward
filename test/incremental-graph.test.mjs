/**
 * Incremental graph freshness and the stat-validated hash cache. ensureFreshGraph never took its
 * incremental branch (the changed workspace hash that brought it there also forced a full
 * rebuild), and every snapshot re-hashed every file. Both must stay exactly as correct as before.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath, readFile, cp, utimes, unlink, stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildGraph, ensureFreshGraph } from '../dist/graph/index.js';
import { computeProviderSourceSnapshot } from '../dist/providers/workspace.js';
import { FileHashCache, FILE_HASH_CACHE } from '../dist/providers/file-hash-cache.js';

async function repo(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-incr-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': 'import { a } from "./a.js";\nexport const b = a + 1;\n',
    'src/c.ts': 'import { b } from "./b.js";\nexport const c = b + 1;\n',
    'test/c.test.ts': 'import { c } from "../src/c.js";\nexport const ok = c === 3;\n',
  };
  for (const [rel, content] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, rel)), { recursive: true }); await writeFile(path.join(root, rel), content); }
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' } }));
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'incr', type: 'module' }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init'); git('config', 'user.email', 't@t.co'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-m', 'base');
  await buildGraph(root, { write: true, providerEvidence: false });
  return root;
}

/** Nodes and edges as comparable sets (stamps, timestamps and provider metadata excluded). */
async function shape(root) {
  const graph = JSON.parse(await readFile(path.join(root, '.graphward/graph/dependency-graph.json'), 'utf8'));
  return {
    nodes: graph.nodes.map(node => `${node.id}|${node.kind}|${node.path ?? ''}`).sort(),
    edges: graph.edges.map(edge => `${edge.from}->${edge.to}|${edge.relation}`).sort(),
  };
}
async function fullRebuildShape(t, root) {
  const copy = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-incr-full-')));
  t.after(() => rm(copy, { recursive: true, force: true }));
  await cp(root, copy, { recursive: true });
  await rm(path.join(copy, '.graphward/graph'), { recursive: true, force: true });
  await buildGraph(copy, { write: true, providerEvidence: false });
  return shape(copy);
}

for (const [name, change] of [
  ['an edited import', async root => writeFile(path.join(root, 'src/c.ts'), 'import { a } from "./a.js";\nexport const c = a + 2;\n')],
  ['an added file', async root => writeFile(path.join(root, 'src/d.ts'), 'import { c } from "./c.js";\nexport const d = c;\n')],
  ['a deleted file', async root => { await unlink(path.join(root, 'test/c.test.ts')); }],
]) {
  test(`after ${name}, ensureFreshGraph refreshes incrementally and matches a full rebuild`, async t => {
    const root = await repo(t);
    await change(root);
    const result = await ensureFreshGraph(root);
    assert.equal(result.refreshed, true, result.staleWarning);
    assert.equal(result.mode, 'incremental', 'a small change must not rebuild the whole graph');
    assert.deepEqual(await shape(root), await fullRebuildShape(t, root));
    assert.deepEqual(await ensureFreshGraph(root), { refreshed: false }, 'a second check with no change does nothing');
  });
}

test('a graph-input change (package manifest) still rebuilds fully', async t => {
  const root = await repo(t);
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'incr', type: 'module', version: '2.0.0' }));
  const result = await ensureFreshGraph(root);
  assert.equal(result.refreshed, true);
  assert.equal(result.mode, 'full');
});

test('snapshots are identical with and without the hash cache, and the cache is reused', async t => {
  const root = await repo(t);
  const old = new Date(Date.now() - 3_600_000);
  for (const rel of ['src/a.ts', 'src/b.ts', 'src/c.ts', 'test/c.test.ts', 'package.json']) await utimes(path.join(root, rel), old, old);
  await new Promise(resolve => setTimeout(resolve, 2_200)); // utimes sets ctime to now: wait out the racy window
  await rm(path.join(root, FILE_HASH_CACHE), { force: true });
  const cold = await computeProviderSourceSnapshot(root);
  const warm = await computeProviderSourceSnapshot(root);
  assert.equal(warm.workspaceHash, cold.workspaceHash);
  assert.deepEqual(warm.sourceHashes, cold.sourceHashes);
  const cache = await FileHashCache.load(root);
  await cache.hash(path.join(root, 'src/a.ts'), 'src/a.ts');
  assert.equal(cache.hits, 1, 'an old, unchanged file is served from the cache');
});

test('content changes are detected even when size and mtime are preserved', async t => {
  const root = await repo(t);
  const file = path.join(root, 'src/a.ts');
  const old = new Date(Date.now() - 3_600_000);
  await utimes(file, old, old);
  const before = await computeProviderSourceSnapshot(root);
  await writeFile(file, 'export const a = 2;\n'); // same length as before
  await utimes(file, old, old); // restore mtime: only ctime reveals the rewrite
  assert.equal((await stat(file)).size, Buffer.byteLength('export const a = 1;\n'));
  const after = await computeProviderSourceSnapshot(root);
  assert.notEqual(after.sourceHashes['src/a.ts'], before.sourceHashes['src/a.ts']);
  assert.notEqual(after.workspaceHash, before.workspaceHash);
});

test('a file rewritten within the racy window is re-hashed, not trusted', async t => {
  const root = await repo(t);
  const file = path.join(root, 'src/b.ts');
  const first = await computeProviderSourceSnapshot(root); // recorded just after the file was written
  await writeFile(file, 'import { a } from "./a.js";\nexport const b = a + 9;\n');
  const second = await computeProviderSourceSnapshot(root);
  assert.notEqual(second.sourceHashes['src/b.ts'], first.sourceHashes['src/b.ts']);
});

/** Outside git (an umbrella folder of several repositories) freshness diffs recorded file digests. */
async function plainFolder(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-incr-nogit-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    'api/app.py': 'from api.models import Item\n\ndef make():\n    return Item()\n',
    'api/models.py': 'class Item:\n    pass\n',
    'web/src/a.ts': 'export const a = 1;\n',
    'web/src/b.ts': 'import { a } from "./a.js";\nexport const b = a + 1;\n',
  };
  for (const [rel, content] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, rel)), { recursive: true }); await writeFile(path.join(root, rel), content); }
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' } }));
  await buildGraph(root, { write: true, providerEvidence: false });
  return root;
}

for (const [name, change] of [
  ['an edited file', async root => writeFile(path.join(root, 'web/src/b.ts'), 'import { a } from "./a.js";\nexport const b = a + 2;\nexport const extra = 3;\n')],
  ['an added file', async root => writeFile(path.join(root, 'web/src/c.ts'), 'import { b } from "./b.js";\nexport const c = b;\n')],
  ['a deleted file', async root => { await unlink(path.join(root, 'api/app.py')); }],
]) {
  test(`outside git, after ${name}, freshness is incremental and matches a full rebuild`, async t => {
    const root = await plainFolder(t);
    await change(root);
    const result = await ensureFreshGraph(root);
    assert.equal(result.refreshed, true, result.staleWarning);
    assert.equal(result.mode, 'incremental', 'a non-git workspace must not rebuild fully for one file');
    assert.deepEqual(await shape(root), await fullRebuildShape(t, root));
    assert.deepEqual(await ensureFreshGraph(root), { refreshed: false });
  });
}

test('outside git, a graph-input change still rebuilds fully', async t => {
  const root = await plainFolder(t);
  await writeFile(path.join(root, 'web/package.json'), JSON.stringify({ name: 'web', type: 'module' }));
  const result = await ensureFreshGraph(root);
  assert.equal(result.mode, 'full');
});
