import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProcess, runProcessSync } from '../dist/process/index.js';

test('GraphWard\'s own git commands leave the index alone, so they never block the user\'s git', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'gw-git-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, encoding: 'utf8' });
  const file = path.join(root, 'a.js'), index = () => readFile(path.join(root, '.git/index'));
  await writeFile(file, 'export const a = 1;\n');
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'start');
  // A new time on an unchanged file is what makes git take index.lock to save its refreshed cache.
  const touch = async seconds => { await utimes(file, new Date(), new Date(Date.now() - seconds * 1000)); return index(); };

  const request = { command: 'git', args: ['status', '--porcelain=v1'], cwd: root };
  let before = await touch(100);
  assert.equal((await runProcess(request)).stdout, '');
  assert.deepEqual(await index(), before);
  assert.equal(runProcessSync(request).stdout, '');
  assert.deepEqual(await index(), before);
  assert.equal((await runProcess({ ...request, env: { ...process.env } })).stdout, '', 'also with an environment of its own');
  assert.deepEqual(await index(), before);

  before = await touch(200);
  git('status');
  assert.notDeepEqual(await index(), before, 'without the setting git does rewrite the index');
});
