/**
 * After an edit the model-free audit rules run on the lines it changed (TKT-037); findings on
 * lines the edit did not touch stay out of the way.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runHook } from '../dist/hooks/index.js';
import { changedLineSet, peerFiles } from '../dist/hooks/edit-audit.js';

const BEFORE = 'export function byName(items) {\n  return items.sort((a, b) => a.name > b.name);\n}\n';
const AFTER = `${BEFORE}\nexport function byPrice(items) {\n  return items.sort((a, b) => a.price > b.price);\n}\n`;

async function project(t, hooks = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-edit-audit-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, 'src/sort.js'), BEFORE);
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { requireValidationOnStop: false, ...hooks } }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init'); git('config', 'user.email', 't@t.co'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-m', 'base');
  return root;
}

const edit = async (root) => {
  const result = await runHook('post-tool-use', root, { session_id: 'audit', cwd: root, tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/sort.js') }, tool_response: { success: true } }, 'claude-code');
  return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput?.additionalContext : undefined;
};

test('a finding on a changed line is reported once; the old one on an untouched line is not', async t => {
  const root = await project(t);
  await writeFile(path.join(root, 'src/sort.js'), AFTER);
  const note = await edit(root);
  assert.match(note, /the audit rules flag lines this edit changed/);
  assert.match(note, /src\/sort\.js:6 \[medium\] sort comparator returns a boolean/);
  assert.doesNotMatch(note, /src\/sort\.js:2 /, 'the pre-existing finding is not the edit\'s');
  assert.equal(await edit(root), undefined, 'the same finding is not repeated');
});

test('editAudit "off" reports nothing', async t => {
  const root = await project(t, { editAudit: 'off' });
  await writeFile(path.join(root, 'src/sort.js'), AFTER);
  assert.equal(await edit(root), undefined);
});

test('changed lines come from the diff; a new file is all changed; peers are capped for large projects', async t => {
  const root = await project(t);
  await writeFile(path.join(root, 'src/sort.js'), AFTER);
  assert.deepEqual([...await changedLineSet(root, 'src/sort.js')], [4, 5, 6, 7]);
  await writeFile(path.join(root, 'src/new.js'), 'export const x = 1;\n');
  assert.equal(await changedLineSet(root, 'src/new.js'), 'all');
  const sources = Array.from({ length: 300 }, (_, i) => `pkg${i % 3}/mod/file${i}.ts`);
  const peers = peerFiles(sources, 'pkg1/mod/file1.ts');
  assert.ok(peers.length <= 61 && peers.includes('pkg1/mod/file1.ts') && peers.every(file => file.startsWith('pkg1/')), 'the files nearest the edited one');
  assert.equal(peerFiles(sources.slice(0, 50), 'pkg1/mod/file1.ts').length, 50, 'small projects compare with everything');
});
