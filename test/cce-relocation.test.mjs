/**
 * CCE indexes are reusable across checkouts. A full index of a mid-size repository takes 4–6
 * minutes, and the index was bound to the absolute path it was built at, so every fresh clone,
 * CI checkout or sandbox started without CCE. A copied index is now rebased onto the project it
 * sits in; per-hit file hashes still decide which spans are current.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath, cp, stat, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { searchCodeContext, resolveCceIndex, CCE_RUN_PATH } from '../dist/providers/cce.js';
import { inspectProjectProviderRuns } from '../dist/providers/project-status.js';
import { computeProviderSourceSnapshot, toCanonicalPath } from '../dist/providers/workspace.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const slug = location => `${path.basename(location).replace(/[^a-zA-Z0-9_-]/g, '-') || 'project'}-${sha(location).slice(0, 6)}`;
const source = 'export function authenticate(token: string) {\n  return token.length > 0;\n}\n';

async function temp(t) { const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'gw-reloc-'))); t.after(() => rm(dir, { recursive: true, force: true })); return dir; }

/** An index as runCceIndex leaves it, built at `root` (optionally in the legacy absolute-only form). */
async function indexAt(root, { legacy = false } = {}) {
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src/auth.ts'), source);
  const project = path.join(root, '.graphward/providers/cce/project');
  await mkdir(path.join(project, 'workspace/src'), { recursive: true });
  await mkdir(path.join(project, 'storage', slug(toCanonicalPath(project))), { recursive: true });
  await writeFile(path.join(project, 'storage', slug(toCanonicalPath(project)), 'marker'), 'index');
  const snapshot = await computeProviderSourceSnapshot(root);
  const manifest = {
    schemaVersion: 1, projectRoot: toCanonicalPath(root), provider: 'cce', providerVersion: '0.4.25', generatedAt: new Date().toISOString(),
    workspaceHash: snapshot.workspaceHash, sourceHashes: snapshot.sourceHashes,
    indexedPath: toCanonicalPath(path.join(project, 'workspace')), storagePath: toCanonicalPath(path.join(project, 'storage')),
    ...(legacy ? {} : { indexedPathRelative: '.graphward/providers/cce/project/workspace', storagePathRelative: '.graphward/providers/cce/project/storage', storagePartition: slug(toCanonicalPath(project)) }),
  };
  await writeFile(path.join(root, CCE_RUN_PATH), JSON.stringify(manifest));
  return manifest;
}

/** Answers like CCE, but only when the query storage carries the index's partition under the query project's slug. */
const runner = (originalWorkspace) => async request => {
  if (request.args?.[0] === '--version') return { command: request.command, args: request.args, exitCode: 0, stdout: 'cce 0.4.25', stderr: '', timedOut: false };
  const partition = path.join(request.cwd, 'storage', slug(toCanonicalPath(request.cwd)), 'marker');
  const found = await stat(partition).then(() => true, () => false);
  return { command: request.command, args: request.args ?? [], exitCode: 0, stdout: found ? `1. ${path.join(originalWorkspace, 'src/auth.ts')}:1\n` : '', stderr: '', timedOut: false };
};

for (const legacy of [false, true]) {
  test(`an index copied to another checkout is rebased and served there (${legacy ? 'legacy absolute manifest' : 'relative manifest'})`, async t => {
    const built = await temp(t); const elsewhere = await temp(t);
    const manifest = await indexAt(built, { legacy });
    await mkdir(path.join(elsewhere, 'src'), { recursive: true });
    await writeFile(path.join(elsewhere, 'src/auth.ts'), source);
    await cp(path.join(built, '.graphward'), path.join(elsewhere, '.graphward'), { recursive: true });
    const status = (await inspectProjectProviderRuns(elsewhere)).find(run => run.name === 'cce');
    assert.equal(status.health, 'current', status.message);
    assert.match(status.message, /relocated from/);
    const result = await searchCodeContext(elsewhere, 'authenticate token', ['src'], { runner: runner(manifest.indexedPath), providerHome: path.join(elsewhere, 'home') });
    assert.equal(result.fallbackUsed, false, result.message);
    assert.ok(result.chunks.some(chunk => chunk.path === 'src/auth.ts' && chunk.provider === 'cce'), JSON.stringify(result.chunks));
  });
}

test('a relocated index never serves a span whose file differs from the indexed bytes', async t => {
  const built = await temp(t); const elsewhere = await temp(t);
  const manifest = await indexAt(built);
  await mkdir(path.join(elsewhere, 'src'), { recursive: true });
  await writeFile(path.join(elsewhere, 'src/auth.ts'), 'export const authenticate = () => true;\n'); // a different checkout state
  await cp(path.join(built, '.graphward'), path.join(elsewhere, '.graphward'), { recursive: true });
  assert.equal((await inspectProjectProviderRuns(elsewhere)).find(run => run.name === 'cce').health, 'stale');
  const result = await searchCodeContext(elsewhere, 'authenticate', ['src'], { runner: runner(manifest.indexedPath), providerHome: path.join(elsewhere, 'home') });
  assert.ok(!result.chunks.some(chunk => chunk.provider === 'cce'), 'stale span must not be served from CCE');
});

test('rebased paths that leave the provider directory are rejected', async t => {
  const root = await temp(t);
  const manifest = await indexAt(root);
  assert.ok(resolveCceIndex(root, manifest));
  assert.equal(resolveCceIndex(root, { ...manifest, storagePathRelative: '../../outside' }), undefined);
  assert.equal(resolveCceIndex(root, { ...manifest, indexedPathRelative: 'src' }), undefined, 'must stay inside .graphward/providers');
  await writeFile(path.join(root, CCE_RUN_PATH), JSON.stringify({ ...manifest, storagePathRelative: '../../outside' }));
  assert.equal((await inspectProjectProviderRuns(root)).find(run => run.name === 'cce').health, 'invalid');
});

test('runCceIndex records project-relative paths and the storage partition', async t => {
  const { runCceIndex } = await import('../dist/providers/cce.js');
  const root = await temp(t);
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src/main.ts'), 'export const main = true;\n');
  const fake = async request => ({ command: request.command, args: request.args ?? [], exitCode: 0, stdout: request.args?.[0] === '--version' ? 'cce 0.4.25' : 'ok', stderr: '', timedOut: false });
  assert.equal((await runCceIndex(root, { runner: fake, providerHome: path.join(root, 'provider-home') })).ok, true);
  const manifest = JSON.parse(await readFile(path.join(root, CCE_RUN_PATH), 'utf8'));
  assert.equal(manifest.indexedPathRelative, '.graphward/providers/cce/project/workspace');
  assert.equal(manifest.storagePathRelative, '.graphward/providers/cce/project/storage');
  assert.equal(manifest.storagePartition, slug(toCanonicalPath(path.join(root, '.graphward/providers/cce/project'))));
});
