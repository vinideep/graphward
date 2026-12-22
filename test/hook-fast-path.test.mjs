/**
 * The hook fast path (benchmark round 16): a typo fix in a comment paid ~2 s of hook time and
 * ~200 tokens of notes it could not use. Trivial requests skip the context pack, comment-only edits
 * skip the edit context and the audit, and the "initialize" nudge goes to the user once a day.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runHook } from '../dist/hooks/index.js';
import { proposedEditIsCommentOnly } from '../dist/verify/trivial-change.js';

const SRC = '// Sorting helpers for the retreival list.\nexport function byName(items) {\n  return items.sort((a, b) => a.name > b.name);\n}\n';

async function project(t, hooks = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-fast-path-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, 'src/sort.js'), SRC);
  await writeFile(path.join(root, 'src/use.js'), 'import { byName } from "./sort.js";\nexport const sorted = byName([]);\n');
  await mkdir(path.join(root, '.graphward/graph'), { recursive: true });
  const node = (id, p) => ({ id, kind: 'module', label: id, path: p });
  await writeFile(path.join(root, '.graphward/graph/dependency-graph.json'), JSON.stringify({ nodes: [node('module:src/sort', 'src/sort.js'), node('module:src/use', 'src/use.js')], edges: [{ from: 'module:src/use', to: 'module:src/sort', relation: 'imports' }] }));
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { requireValidationOnStop: false, ...hooks } }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init'); git('config', 'user.email', 't@t.co'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-m', 'base');
  return root;
}

const note = result => result.stdout ? JSON.parse(result.stdout).hookSpecificOutput?.additionalContext : undefined;

test('a proposed edit is comment-only only when the code is unchanged', async t => {
  const root = await project(t);
  const check = edits => proposedEditIsCommentOnly(root, 'src/sort.js', edits);
  assert.equal(await check([{ old_string: 'retreival', new_string: 'retrieval' }]), true, 'typo in a comment');
  assert.equal(await check([{ old_string: 'a.name > b.name', new_string: 'a.name.localeCompare(b.name)' }]), false, 'code');
  assert.equal(await check([{ old_string: '  return items', new_string: '  // return items' }]), false, 'commenting code out');
  assert.equal(await check([{ old_string: 'not in the file', new_string: 'x' }]), false, 'text not found');
  assert.equal(await check([{ old_string: 'retreival', new_string: 'retreival' }]), false, 'no change');
  assert.equal(await check([]), false, 'nothing proposed');
});

test('a comment-only edit gets no edit context; a code edit still does', async t => {
  const root = await project(t);
  const pre = tool_input => runHook('pre-tool-use', root, { session_id: 'fast', cwd: root, tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/sort.js'), ...tool_input } }, 'claude-code');
  assert.equal(note(await pre({ old_string: 'retreival', new_string: 'retrieval' })), undefined);
  assert.match(note(await pre({ old_string: 'export function byName(', new_string: 'export function byLabel(' })) ?? '', /imported by src\/use\.js/);
});

test('a comment-only change is not audited; a code change on the same file is', async t => {
  const root = await project(t);
  const post = async () => note(await runHook('post-tool-use', root, { session_id: 'fast', cwd: root, tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/sort.js') }, tool_response: { success: true } }, 'claude-code'));
  await writeFile(path.join(root, 'src/sort.js'), SRC.replace('retreival', 'retrieval'));
  assert.equal(await post(), undefined);
  await writeFile(path.join(root, 'src/sort.js'), `${SRC}export function byPrice(items) {\n  return items.sort((a, b) => a.price > b.price);\n}\n`);
  assert.match(await post() ?? '', /sort comparator returns a boolean/);
});

test('a trivial request gets the triage line only; other requests still get the pack', async t => {
  const root = await project(t, { promptContext: 'auto', promptTriage: 'auto' });
  const prompt = async text => note(await runHook('user-prompt-submit', root, { session_id: 'fast', cwd: root, prompt: text }, 'claude-code'));
  const trivial = await prompt('Fix the typo "retreival" in the comment near the top of src/sort.js.');
  assert.match(trivial ?? '', /concrete chore/);
  assert.doesNotMatch(trivial ?? '', /GraphWard context for this request/);
  assert.match(await prompt('Which files call byName and what would break if it returned a new array?') ?? '', /src\/sort\.js/);
});

test('the initialize nudge is shown to the user once a day, never in the agent context', async t => {
  const root = await project(t);
  const start = async session => (await runHook('session-start', root, { session_id: session, cwd: root, source: 'startup' }, 'claude-code')).stdout;
  const first = JSON.parse(await start('s1'));
  assert.match(first.systemMessage, /no persisted intelligence yet/);
  assert.equal(first.hookSpecificOutput, undefined);
  assert.equal(await start('s2'), undefined);
});
