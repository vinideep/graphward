/**
 * Lazy prompt-derived task contracts (hooks.taskGate = "auto-low-risk"). The 2026-11 benchmark
 * showed every GraphWard edit task spending ~4 turns on blocked edit -> ToolSearch -> propose ->
 * prepare before the first edit. For a bug-fix/chore request the PreToolUse hook now scopes the
 * contract to the edited files itself; anything else still needs explicit approval.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runHook, scriptWriteTargets, inPlaceEditTargets, likelyShellWriteTargets } from '../dist/hooks/index.js';
import { resolveSessionTask, proposeTask, observeUserPrompt, confirmationChallenge, promptSupportedKind } from '../dist/aidlc/task-contract.js';
import { createConsolidatedRegistry } from '../dist/mcp/consolidated.js';

async function project(t, hooks = { taskGate: 'auto-low-risk' }) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-lazy-')));
  // A background index may still run in the folder, and Windows refuses to delete it until then.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  for (const name of ['index', 'a', 'b', 'c', 'd', 'e', 'f']) await writeFile(path.join(root, `src/${name}.ts`), `export const ${name} = 1;\n`);
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks }));
  await writeFile(path.join(root, '.graphward/install-manifest.json'), JSON.stringify({ schemaVersion: 1 }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init'); git('config', 'user.email', 't@t.co'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-m', 'base');
  return root;
}
const prompt = (root, text, session = 's') => runHook('user-prompt-submit', root, { session_id: session, prompt: text, cwd: root }, 'claude-code');
const edit = async (root, file, session = 's') => (await runHook('pre-tool-use', root, { session_id: session, cwd: root, tool_name: 'Edit', tool_input: { file_path: path.join(root, file), old_string: '1', new_string: '2' } }, 'claude-code')).stdout ?? '';
const denied = out => /"permissionDecision"\s*:\s*"deny"/.test(out);

test('the classifier reads only change requests of a low-risk kind as prompt-derivable', () => {
  assert.equal(promptSupportedKind('Bug report: X is broken. Please find the cause and fix it.'), 'fix');
  assert.equal(promptSupportedKind('Fix the typo in the README comment'), 'chore');
  assert.equal(promptSupportedKind('Add a --fail-on-stale flag to the CLI'), undefined);
  assert.equal(promptSupportedKind('Rename readRecords to readVerificationRecords everywhere'), 'refactor');
  assert.equal(promptSupportedKind('Add a --fail-on-stale flag to `gw freshness` that exits with status code 2 when stale'), 'feature');
  assert.equal(promptSupportedKind('Add authentication to the admin endpoints'), undefined);
  assert.equal(promptSupportedKind('Refactor the code to be cleaner'), undefined);
  assert.equal(promptSupportedKind('Why is the build failing?'), undefined);
});

test('a bug-fix request lets the first edit through with a contract scoped to that file', async t => {
  const root = await project(t);
  await prompt(root, 'Please fix the bug in src/index.ts where value is wrong');
  const out = await edit(root, 'src/index.ts');
  assert.equal(denied(out), false, out);
  assert.match(out, /scoped task .* from the user's request/);
  const task = await resolveSessionTask(root, 'claude-code', 's');
  assert.deepEqual(task.contract.scope, ['src/index.ts']);
  assert.equal(task.contract.kind, 'fix');
  assert.equal(task.confirmation.assurance, 'prompt-derived');
  assert.ok(task.context, 'context was prepared and bound in the hook');
});

test('later edits widen a prompt-derived scope up to the limit, then require approval', async t => {
  const root = await project(t);
  await prompt(root, 'Please fix the broken export values');
  for (const file of ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts']) assert.equal(denied(await edit(root, file)), false, file);
  assert.equal((await resolveSessionTask(root, 'claude-code', 's')).contract.scope.length, 6);
  const beyond = await edit(root, 'src/index.ts');
  assert.ok(denied(beyond));
  assert.match(beyond, /Automatic scoping did not apply: automatic scope would be scope has 7 entries/);
});

test('an underspecified feature request never gets an automatic contract', async t => {
  const root = await project(t);
  await prompt(root, 'Add a --fail-on-stale flag to the freshness command');
  const out = await edit(root, 'src/index.ts');
  assert.ok(denied(out));
  assert.match(out, /not a bug fix, trivial chore or fully specified feature\/refactor/);
  assert.equal(await resolveSessionTask(root, 'claude-code', 's'), undefined);
});

test('a contract the user approved explicitly is never widened silently', async t => {
  const root = await project(t);
  await prompt(root, 'Please fix the bug in src/index.ts');
  const contract = { kind: 'feature', request: 'Change index', intendedUsers: ['dev'], behavior: ['b'], nonGoals: [], acceptanceCriteria: ['c'], scope: ['src/index.ts'], constraints: [], questions: [] };
  const proposal = await proposeTask(root, contract, { taskId: 'explicit', host: 'claude-code', sessionId: 's' });
  await observeUserPrompt(root, 'claude-code', 's', confirmationChallenge(proposal.task));
  const out = await edit(root, 'src/a.ts');
  assert.ok(denied(out));
  assert.match(out, /approved explicitly; propose a new revision to widen it/);
});

test('a feature request filed as a chore is not auto-confirmed', async t => {
  const root = await project(t);
  await prompt(root, 'Add a --fail-on-stale flag to the freshness command');
  const chore = { kind: 'chore', request: 'Add flag', intendedUsers: ['dev'], behavior: ['b'], nonGoals: [], acceptanceCriteria: ['c'], scope: ['src/index.ts'], constraints: [], questions: [] };
  const proposal = await proposeTask(root, chore, { taskId: 'mislabelled', host: 'claude-code', sessionId: 's' });
  assert.equal(proposal.status, 'confirmation-required');
  assert.ok(proposal.autoConfirmation.reasons.some(reason => /does not read as|is not a bug fix/.test(reason)));
});

test('confirm mode keeps today\'s behaviour: no automatic contract', async t => {
  const root = await project(t, { taskGate: 'confirm' });
  await prompt(root, 'Please fix the bug in src/index.ts');
  assert.ok(denied(await edit(root, 'src/index.ts')));
  assert.equal(await resolveSessionTask(root, 'claude-code', 's'), undefined);
});

test('an auto-confirmed proposal over MCP is prepared and bound in the same call', async t => {
  const root = await project(t);
  await prompt(root, 'Please fix the bug in src/index.ts', 'mcp-session');
  const registry = await createConsolidatedRegistry(root);
  const contract = { kind: 'fix', request: 'Fix index', intendedUsers: ['dev'], behavior: ['b'], nonGoals: [], acceptanceCriteria: ['c'], scope: ['src/index.ts'], constraints: [], questions: [] };
  const result = await registry.execute('propose_task_contract', { contract, host: 'claude-code', sessionId: 'mcp-session' });
  assert.equal(result.status, 'confirmed');
  assert.equal(result.contextPrepared, true, result.next);
  assert.equal(denied(await edit(root, 'src/index.ts', 'mcp-session')), false);
});

test('in-place stream edits expose their targets only when that is all the command writes', async () => {
  const { inPlaceEditTargets } = await import('../dist/hooks/index.js');
  assert.deepEqual(inPlaceEditTargets("sed -i 's|a|b|' src/x.ts"), ['src/x.ts']);
  assert.deepEqual(inPlaceEditTargets("sed -i '' -e 's/a/b/' src/x.ts src/y.ts; grep -n b src/x.ts"), ['src/x.ts', 'src/y.ts']);
  assert.deepEqual(inPlaceEditTargets("perl -pi -e 's/a/b/' src/x.ts"), ['src/x.ts']);
  assert.equal(inPlaceEditTargets("sed 's/a/b/' src/x.ts"), undefined, 'not in place: prints only');
  assert.equal(inPlaceEditTargets("sed -i 's/a/b/' src/x.ts > out.txt"), undefined, 'a redirect writes elsewhere');
  assert.equal(inPlaceEditTargets("sed -i 's/a/b/w other.txt' src/x.ts"), undefined, 'the w command writes another file');
  assert.equal(inPlaceEditTargets("sed -i -f script.sed src/x.ts"), undefined);
  assert.equal(inPlaceEditTargets("python3 - <<'E'\nopen('x','w')\nE"), undefined);
  assert.equal(inPlaceEditTargets("sed -i 's/a/b/' src/x.ts && rm -rf build"), undefined);
});

test('a bug-fix request lets a sed -i edit through with a scoped contract', async t => {
  const root = await project(t);
  await prompt(root, 'Please fix the bug in src/index.ts');
  const out = (await runHook('pre-tool-use', root, { session_id: 's', cwd: root, tool_name: 'Bash', tool_input: { command: "sed -i 's/1/2/' src/index.ts" } }, 'claude-code')).stdout ?? '';
  assert.equal(denied(out), false, out);
  assert.deepEqual((await resolveSessionTask(root, 'claude-code', 's')).contract.scope, ['src/index.ts']);
});

test('a fully specified feature is approved by its prompt and recorded as prompt-derived', async t => {
  const root = await project(t);
  await prompt(root, 'Add a --fail-on-stale flag to the freshness command in src/index.ts: when stale it must exit with status code 2');
  const out = await edit(root, 'src/index.ts');
  assert.equal(denied(out), false, out);
  const task = await resolveSessionTask(root, 'claude-code', 's');
  assert.equal(task.contract.kind, 'feature');
  assert.equal(task.confirmation.assurance, 'prompt-derived');
  assert.match(task.confirmation.quote, /fail-on-stale/);
});

test('a fully specified rename is approved by its prompt', async t => {
  const root = await project(t);
  await prompt(root, 'Rename the function readValue in src/index.ts to readCurrentValue and update its callers');
  const out = await edit(root, 'src/index.ts');
  assert.equal(denied(out), false, out);
  assert.equal((await resolveSessionTask(root, 'claude-code', 's')).contract.kind, 'refactor');
});

test('a concrete feature touching a sensitive path still needs explicit approval', async t => {
  const root = await project(t);
  await prompt(root, 'Add a --fail-on-stale flag to src/index.ts that must exit with status code 2 when stale');
  const out = await edit(root, 'src/auth/session.ts');
  assert.ok(denied(out), out);
  assert.match(out, /sensitive/);
});

test('heredoc scripts expose only literal write targets', () => {
  assert.deepEqual(scriptWriteTargets("python3 - <<'EOF'\np='src/a.ts'\ns=open(p).read()\nopen(p,'w').write(s)\nEOF"), ['src/a.ts']);
  assert.deepEqual(scriptWriteTargets("cd sub && python3 - <<'EOF'\nwith open('x.py', 'w') as f:\n    f.write('1')\nEOF"), [path.join('sub', 'x.py')]);
  assert.deepEqual(scriptWriteTargets("node <<'EOF'\nrequire('fs').writeFileSync('src/b.ts', 'x');\nEOF"), ['src/b.ts']);
  assert.deepEqual(scriptWriteTargets("cat > src/new.ts <<'EOF'\nexport const x = 1;\nEOF"), ['src/new.ts']);
  assert.equal(scriptWriteTargets("python3 - <<'EOF'\nimport os\nos.remove('a')\nEOF"), undefined, 'deletes are not edits');
  assert.equal(scriptWriteTargets("python3 - <<'EOF'\nimport sys\nopen(sys.argv[1],'w').write('x')\nEOF"), undefined, 'dynamic paths are unknown');
  assert.equal(scriptWriteTargets("node <<'EOF'\nrequire('child_process').execSync('rm -rf x')\nEOF"), undefined);
});

test('the spec reminder reads edits wrapped in other commands (likelyShellWriteTargets)', () => {
  // Both shapes come from round 6 of the spec benchmark (s7): the strict detectors see neither.
  const wrappedPython = "python3 - <<'EOF'\np='src/config/index.ts'\ns=open(p).read()\nopen(p,'w').write(s)\nEOF\ncat package.json | grep build; ls test | head -3";
  const wrappedCat = "head -12 test/a.test.mjs; cat > test/b.test.mjs <<'EOF'\nimport test from 'node:test';\nEOF\nnpm run build 2>&1 | tail -5 && node --test test/b.test.mjs 2>&1 | tail -15";
  assert.equal(scriptWriteTargets(wrappedPython), undefined, 'the gate stays strict');
  assert.deepEqual(likelyShellWriteTargets(wrappedPython), ['src/config/index.ts']);
  assert.deepEqual(likelyShellWriteTargets(wrappedCat), ['test/b.test.mjs']);
  assert.deepEqual(likelyShellWriteTargets("sed -i 's/a/b/;s/c/d/' src/x.ts && npm test"), ['src/x.ts']);
  assert.deepEqual(likelyShellWriteTargets('echo hi >> src/a.ts; printf x | tee -a src/b.ts'), ['src/a.ts', 'src/b.ts']);
  for (const quiet of ['echo "a > b" | grep x', 'npm run build 2>&1 | tail -5', 'node --test t.mjs > /dev/null 2>&1', 'grep -n foo src/a.ts | head']) assert.deepEqual(likelyShellWriteTargets(quiet), [], quiet);
});

test('a bug-fix request lets a python heredoc edit through with a scoped contract', async t => {
  const root = await project(t);
  await prompt(root, 'Please fix the bug in src/index.ts');
  const command = "python3 - <<'EOF'\np='src/index.ts'\ns=open(p).read()\nopen(p,'w').write(s.replace('1','2'))\nEOF";
  const out = (await runHook('pre-tool-use', root, { session_id: 's', cwd: root, tool_name: 'Bash', tool_input: { command } }, 'claude-code')).stdout ?? '';
  assert.equal(denied(out), false, out);
  assert.deepEqual((await resolveSessionTask(root, 'claude-code', 's')).contract.scope, ['src/index.ts']);
});

test('an in-place edit followed by build/test/diff checks still exposes its targets', () => {
  assert.deepEqual(inPlaceEditTargets("sed -i '' 's/\\breadRecords\\b/readVerificationRecords/g' src/a.ts test/b.mjs && git diff --stat && (npm run build 2>&1 | tail -5) && node --test test/b.mjs"), ['src/a.ts', 'test/b.mjs']);
  assert.deepEqual(inPlaceEditTargets("perl -pi -e 's/a/b/g' src/a.ts; npm test"), ['src/a.ts']);
  assert.equal(inPlaceEditTargets("sed -i '' 's/a/b/' src/a.ts && npm run build && rm -rf src"), undefined, 'a non-check command after the edit stays opaque');
  assert.equal(inPlaceEditTargets("sed -i '' 's/a/b/' src/a.ts && node --test > src/out.txt"), undefined, 'a redirect into the project is not a check');
  assert.equal(inPlaceEditTargets("npm run build && sed -i '' 's/a/b/' src/a.ts"), undefined, 'checks must follow the edit');
});
