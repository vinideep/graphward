/**
 * After compaction, SessionStart (source "compact") restores the task state from GraphWard's
 * records and keeps the session's hook state, which a fresh start resets.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runHook } from '../dist/hooks/index.js';

async function project(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-compact-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, 'src/report.js'), 'export function report(items) {\n  return items.join("\\n");\n}\n');
  await writeFile(path.join(root, 'src/cli.js'), 'import { report } from "./report.js";\nconsole.log(report(["a"]));\n');
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { promptContext: 'off', promptTriage: 'off', requireValidationOnStop: false } }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init'); git('config', 'user.email', 't@t.co'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-m', 'base');
  return root;
}

const session = 'compact-1';
const hook = (root, event, input) => runHook(event, root, { session_id: session, cwd: root, ...input }, 'claude-code');

test('after compaction the request, the answers, the changed files and stale callers come back', async t => {
  const root = await project(t);
  await hook(root, 'session-start', { source: 'startup' });
  await hook(root, 'user-prompt-submit', { prompt: 'Make the report print a count line after the list.' });
  await hook(root, 'post-tool-use', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Where should the count line go?' }] }, tool_response: { answers: { 'Where should the count line go?': 'stderr, as "N items found"' } } });
  await writeFile(path.join(root, 'src/report.js'), 'export function report(items, stream) {\n  stream.write(`${items.length} items found\\n`);\n  return items.join("\\n");\n}\n');
  const statePath = path.join(root, `.graphward/.hooks-state/${session}.json`);
  const before = JSON.parse(await readFile(statePath, 'utf8'));
  await writeFile(statePath, JSON.stringify({ ...before, observedRuns: [{ command: 'npm test', hashes: {}, at: new Date().toISOString() }] }));

  const result = await hook(root, 'session-start', { source: 'compact' });
  const note = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  assert.match(note, /restored after the conversation was compacted/);
  assert.match(note, /The user's request: "Make the report print a count line after the list\."/);
  assert.match(note, /Where should the count line go\? → stderr, as "N items found"/);
  assert.match(note, /Changed source files: src\/report\.js\./);
  assert.match(note, /not verified yet/);
  assert.match(note, /`report` now takes 2 argument\(s\) \(was 1\); not updated: src\/cli\.js:2/);
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).observedRuns.length, 1, 'the session state is kept');

  await hook(root, 'session-start', { source: 'startup' });
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).observedRuns, undefined, 'a fresh start still resets it');
});

test('nothing to restore, or compactState off: no note', async t => {
  const root = await project(t);
  assert.equal((await hook(root, 'session-start', { source: 'compact' })).stdout, undefined);
  await hook(root, 'user-prompt-submit', { prompt: 'Make the report print a count line after the list.' });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { compactState: 'off', requireValidationOnStop: false } }));
  assert.equal((await hook(root, 'session-start', { source: 'compact' })).stdout, undefined);
});
