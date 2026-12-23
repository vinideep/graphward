/** `npm publish` stops when package.json was edited by hand and the other version lines were not. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/check-release.mjs', import.meta.url));
const run = (root, ...args) => spawnSync(process.execPath, [SCRIPT, root, ...args], { encoding: 'utf8' });

async function release(t, { version = '2.0.1', readme = '2.0.0', lock = '2.0.0', changelog = '## 2.0.1 - 2026-12-22\n' } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'gw-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'x', version }));
  await writeFile(path.join(root, 'package-lock.json'), JSON.stringify({ name: 'x', version: lock, packages: { '': { name: 'x', version: lock }, 'node_modules/y': { version: '2.0.0' } } }));
  await writeFile(path.join(root, 'README.md'), `**Current source candidate — December 1, 2026:** this checkout declares package version \`${readme}\`, not a published release.\n`);
  await writeFile(path.join(root, 'CHANGELOG.md'), `# Changelog\n\n${changelog}`);
  return root;
}

test('a hand-edited version stops the publish, and --fix brings the other files along', async t => {
  const root = await release(t);
  const before = run(root);
  assert.equal(before.status, 1);
  assert.match(before.stderr, /Not ready to publish 2\.0\.1:\n {2}- README\.md says 2\.0\.0\n {2}- package-lock\.json says 2\.0\.0\nRun `npm run release:fix`/);
  assert.equal(run(root, '--fix').status, 0);
  assert.equal(run(root).status, 0);
  const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
  assert.deepEqual([lock.version, lock.packages[''].version, lock.packages['node_modules/y'].version], ['2.0.1', '2.0.1', '2.0.0']);
});

test('a release without its changelog entry is stopped; a pre-release is not', async t => {
  const missing = run(await release(t, { readme: '2.0.1', lock: '2.0.1', changelog: '## 2.0.10 - 2026-12-01\n' }));
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no "## 2\.0\.1" heading: is the release branch merged\?/);
  assert.ok(!missing.stderr.includes('release:fix'), 'nothing there can be fixed by a script');
  assert.equal(run(await release(t, { version: '2.1.0-beta.1', readme: '2.1.0-beta.1', lock: '2.1.0-beta.1' })).status, 0);
});

test('publishing this package runs the check', async () => {
  const { scripts } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(scripts.prepublishOnly, 'node scripts/check-release.mjs');
});
