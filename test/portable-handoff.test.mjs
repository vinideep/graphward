/**
 * A handoff that travels (TKT-025): written in one clone, loaded in another. Its changes arrive
 * byte for byte, its checks count only for the files they ran on, secrets stay behind, and nothing
 * is overwritten.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkStatuses, createPortableHandoff, loadPortableHandoff, readPortableHandoff, renderHandoffMarkdown, writePortableHandoff } from '../dist/flight/portable.js';
import { createSessionHandoff, getSessionHandoff } from '../dist/flight/index.js';
import { runHook } from '../dist/hooks/index.js';
import { recordAskResponse, recordUserPrompt } from '../dist/spec/answers.js';
import { RECEIPT_SCHEMA_VERSION, hashFiles, writeRecord } from '../dist/verify/index.js';

const CLI = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
const cli = (cwd, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });

async function clones(t) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-portable-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const sender = path.join(base, 'sender');
  await mkdir(path.join(sender, 'src'), { recursive: true });
  await writeFile(path.join(sender, '.gitignore'), '.graphward/\n');
  await writeFile(path.join(sender, 'src/a.js'), 'export const a = 1;\n');
  await writeFile(path.join(sender, 'src/old.js'), 'export const old = 1;\n');
  // Git for Windows changes line endings by default; these tests compare bytes.
  git(sender, 'init', '-q', '-b', 'work'); git(sender, 'config', 'core.autocrlf', 'false'); git(sender, 'add', '-A'); git(sender, 'commit', '-qm', 'base');
  const receiver = path.join(base, 'receiver');
  const clone = (autocrlf = 'false') => git(base, 'clone', '-q', '-c', `core.autocrlf=${autocrlf}`, sender, receiver);
  return { base, sender, receiver, clone, packet: path.join(base, 'work.json') };
}

/** A verification record of the working tree as it is, as Stop writes it. */
async function recordCheck(root, files, verdict = 'pass') {
  await writeRecord(root, {
    schemaVersion: 1, createdAt: new Date().toISOString(), head: git(root, 'rev-parse', 'HEAD').trim(), gitAvailable: true, verdict,
    commands: [{ command: 'npm test', exitCode: verdict === 'pass' ? 0 : 1, durationMs: 5 }], files: await hashFiles(root, files),
  });
}

test('uncommitted work reaches a fresh clone byte for byte, with its checks', async t => {
  const { sender, receiver, clone, packet } = await clones(t);
  clone();
  const binary = Buffer.from([0, 255, 1, 254, 10, 13, 0]);
  await writeFile(path.join(sender, 'src/a.js'), 'export const a = 2;\n');
  await rm(path.join(sender, 'src/old.js'));
  await writeFile(path.join(sender, 'config.yml'), 'level: 1\n');
  await writeFile(path.join(sender, 'notes in progress.md'), 'half done, näher\n');
  await writeFile(path.join(sender, 'latin1.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 10]));
  await writeFile(path.join(sender, 'logo.bin'), binary);
  await writeFile(path.join(sender, 'run.sh'), '#!/bin/sh\necho hi\n'); await chmod(path.join(sender, 'run.sh'), 0o755);
  git(sender, 'add', 'config.yml');
  // A user's diff settings must not change the patch.
  git(sender, 'config', 'diff.noprefix', 'true'); git(sender, 'config', 'color.ui', 'always');
  const files = ['config.yml', 'latin1.txt', 'logo.bin', 'notes in progress.md', 'run.sh', 'src/a.js', 'src/old.js'];
  await recordCheck(sender, files);

  const status = git(sender, '-c', 'color.ui=never', 'status', '--porcelain');
  const handoff = await createPortableHandoff(sender, { note: 'Rename left', out: packet });
  await writePortableHandoff(sender, handoff, packet);
  assert.equal(git(sender, '-c', 'color.ui=never', 'status', '--porcelain'), status, 'the sender\'s staging is untouched');
  assert.deepEqual(handoff.changes.files, files);
  assert.equal(handoff.base.commit, git(sender, 'rev-parse', 'HEAD').trim());
  assert.equal(handoff.base.branch, 'work');
  assert.equal(handoff.checks[0].commit, handoff.base.commit);

  const [before] = await checkStatuses(receiver, handoff.checks);
  assert.equal(before.status, 'stale', 'the check ran on changes that are not here yet');
  const loaded = await loadPortableHandoff(receiver, packet);
  assert.deepEqual(loaded.applied, files);
  for (const file of files.filter(item => item !== 'src/old.js')) assert.deepEqual(await readFile(path.join(receiver, file)), await readFile(path.join(sender, file)), file);
  await assert.rejects(stat(path.join(receiver, 'src/old.js')), 'a deletion travels too');
  if (process.platform !== 'win32') assert.ok((await stat(path.join(receiver, 'run.sh'))).mode & 0o100, 'the executable bit travels');
  assert.equal(loaded.checks[0].status, 'recorded');

  // Committing exactly these changes keeps the check; any other change ends it.
  git(receiver, 'add', '-A'); git(receiver, 'commit', '-qm', 'the work');
  assert.equal((await checkStatuses(receiver, handoff.checks))[0].status, 'recorded');
  await writeFile(path.join(receiver, 'src/new.js'), 'export {};\n');
  const [after] = await checkStatuses(receiver, handoff.checks);
  assert.equal(after.status, 'stale');
  assert.match(after.reason, /other contents of src\/new\.js/);
});

test('a packet committed on the branch: checks hold there, and are stale at another commit', async t => {
  const { sender, receiver, clone } = await clones(t);
  await recordCheck(sender, []);
  const out = 'docs/handoff.json';
  await writePortableHandoff(sender, await createPortableHandoff(sender, { out }), out);
  git(sender, 'add', '-A'); git(sender, 'commit', '-qm', 'handoff');
  clone();
  assert.match(cli(receiver, 'handoff', 'get', out).stdout, /passed: `npm test` on [0-9a-f]{7}\n/, 'only the packet itself was added');
  // Made again, the packet does not carry itself.
  assert.deepEqual((await createPortableHandoff(sender, { out })).changes.files, []);

  await writeFile(path.join(sender, 'src/a.js'), 'export const a = 3;\n'); git(sender, 'commit', '-qam', 'more');
  git(receiver, 'pull', '-q');
  assert.match(cli(receiver, 'handoff', 'get', out).stdout, /passed: `npm test` on [0-9a-f]{7} \(stale here: it ran on commit [0-9a-f]{7} with other contents of src\/a\.js\)/);

  const packet = await readPortableHandoff(path.join(receiver, out));
  const [unknown] = await checkStatuses(receiver, [{ ...packet.checks[0], commit: 'a'.repeat(40) }]);
  assert.match(unknown.reason, /this clone does not have/);
});

test('files that look like secrets stay behind and are named', async t => {
  const { sender } = await clones(t);
  const token = `ghp_${'a1B2'.repeat(9)}`;
  await writeFile(path.join(sender, '.env'), 'X=1\n');
  await writeFile(path.join(sender, '.env.example'), 'X=\n');
  await writeFile(path.join(sender, 'server.pem'), 'x\n');
  await writeFile(path.join(sender, 'src/a.js'), `export const a = 2;\nconst t = "${token}";\n`);
  const handoff = await createPortableHandoff(sender);
  assert.deepEqual(handoff.changes.files, ['.env.example']);
  assert.deepEqual(handoff.leftOut.map(item => item.path), ['.env', 'server.pem', 'src/a.js']);
  assert.match(handoff.leftOut[2].reason, /line 2 looks like a secret/);
  assert.ok(!JSON.stringify(handoff).includes(token));
  const forced = await createPortableHandoff(sender, { force: true });
  assert.deepEqual(forced.changes.files, ['.env.example', 'src/a.js'], '--force is for a false alarm, never for .env');
});

test('loading never overwrites local work, and says what to do when the changes do not fit', async t => {
  const { sender, receiver, clone, packet } = await clones(t);
  clone();
  await writeFile(path.join(sender, 'src/a.js'), 'export const a = 2;\n');
  await writeFile(path.join(sender, 'src/b.js'), 'export const b = 2;\n');
  const handoff = await createPortableHandoff(sender);
  await writePortableHandoff(sender, handoff, packet);

  await writeFile(path.join(receiver, 'src/a.js'), 'mine\n');
  await assert.rejects(loadPortableHandoff(receiver, packet), /Nothing was applied: src\/a\.js has uncommitted changes here/);
  assert.equal(await readFile(path.join(receiver, 'src/a.js'), 'utf8'), 'mine\n');
  await assert.rejects(stat(path.join(receiver, 'src/b.js')), 'no part of it was applied');

  git(receiver, 'commit', '-qam', 'mine');
  await assert.rejects(loadPortableHandoff(receiver, packet), new RegExp(`start from commit ${handoff.base.commit.slice(0, 7)} on work and do not fit the files here\\. Check out`));

  git(receiver, 'reset', '-q', '--hard', 'HEAD~1');
  await writeFile(packet, JSON.stringify({ ...handoff, changes: { ...handoff.changes, patch: handoff.changes.patch.replace('a = 2', 'a = 9') } }));
  await assert.rejects(loadPortableHandoff(receiver, packet), /do not match their checksum/);
  await writeFile(packet, '{"kind":"graphward-handoff","schemaVersion":2}');
  await assert.rejects(loadPortableHandoff(receiver, packet), /not a handoff packet/);
  await writeFile(packet, JSON.stringify({ ...handoff, note: { not: 'text' } }));
  await assert.rejects(loadPortableHandoff(receiver, packet), /not a handoff packet/);
  assert.equal(git(receiver, 'status', '--porcelain'), '');
});

test('a patch may not write secrets, GraphWard state or paths outside the project', async t => {
  const { sender, receiver, clone, packet } = await clones(t);
  clone();
  const { createHash } = await import('node:crypto');
  const base = await createPortableHandoff(sender);
  const attempt = async target => {
    const patch = `diff --git a/${target} b/${target}\nnew file mode 100644\n--- /dev/null\n+++ b/${target}\n@@ -0,0 +1 @@\n+x\n`;
    await writeFile(packet, JSON.stringify({ ...base, changes: { files: ['src/fine.js'], patch, encoding: 'utf8', sha256: createHash('sha256').update(patch).digest('hex') } }));
    await assert.rejects(loadPortableHandoff(receiver, packet), undefined, target);
  };
  for (const target of ['.graphward/gw.config.json', '.GraphWard/gw.config.json', '.env', '../outside.js', '.git/hooks/pre-commit']) await attempt(target);
  await assert.rejects(stat(path.join(receiver, '..', 'outside.js')));
  await assert.rejects(stat(path.join(receiver, '.git/hooks/pre-commit')));
});

test('the next agent session starts from a loaded handoff until its work is committed', async t => {
  const { sender, receiver, clone, packet } = await clones(t);
  clone();
  await recordUserPrompt(sender, 's1', 'Make the report print a count line. Ask me@corp.example if unsure.');
  await recordAskResponse(sender, 's1', [{ question: 'Where does the count go?' }], { answers: { 'Where does the count go?': 'stderr' } });
  await writeFile(path.join(sender, 'src/a.js'), 'export const a = 2;\n');
  await recordCheck(sender, ['src/a.js'], 'fail');
  await writePortableHandoff(sender, await createPortableHandoff(sender, { note: 'tests still red' }), packet);
  assert.ok(!(await readFile(packet, 'utf8')).includes('me@corp.example'));
  await loadPortableHandoff(receiver, packet);

  await mkdir(path.join(receiver, '.graphward/knowledge-base'), { recursive: true });
  const start = async session => {
    const { stdout } = await runHook('session-start', receiver, { session_id: session, cwd: receiver, source: 'startup' }, 'claude-code');
    return stdout ? JSON.parse(stdout).hookSpecificOutput?.additionalContext : undefined;
  };
  const note = await start('r1');
  assert.match(note, /The request there: "Make the report print a count line\./);
  assert.match(note, /Where does the count go\? → stderr/);
  assert.match(note, /Note: "tests still red"/);
  assert.match(note, /uncommitted changes are in this checkout: src\/a\.js\./);
  assert.match(note, /Last check there FAILED: `npm test` on [0-9a-f]{7}$/m);
  assert.match(await start('r2') ?? '', /src\/a\.js/, 'still open in a second session');
  git(receiver, 'commit', '-qam', 'done');
  assert.equal(await start('r3'), undefined, 'gone once the work is committed');

  // For a pull request: decisions and checks, not the user's own messages or the patch.
  const markdown = renderHandoffMarkdown(await readPortableHandoff(packet));
  assert.match(markdown, /Where does the count go\? → stderr/);
  assert.ok(!markdown.includes('Make the report print') && !markdown.includes('diff --git'));
  assert.equal((await createPortableHandoff(sender, { withoutRequest: true })).request, undefined);
});

test('a check still counts in a clone that writes other line endings', async t => {
  const { sender, receiver, clone, packet } = await clones(t);
  clone('true');
  await writeFile(path.join(sender, 'src/a.js'), 'export const a = 2;\n');
  await recordCheck(sender, ['src/a.js']);
  await writePortableHandoff(sender, await createPortableHandoff(sender), packet);
  const loaded = await loadPortableHandoff(receiver, packet);
  assert.equal(await readFile(path.join(receiver, 'src/a.js'), 'utf8'), 'export const a = 2;\r\n');
  assert.equal(loaded.checks[0].status, 'recorded');
  await writeFile(path.join(receiver, 'src/a.js'), 'export const a = 3;\r\n');
  assert.equal((await checkStatuses(receiver, loaded.handoff.checks))[0].status, 'stale');
});

test('the command line writes, shows and loads a packet', async t => {
  const { sender, receiver, clone, packet } = await clones(t);
  clone();
  await writeFile(path.join(sender, 'src/a.js'), 'export const a = 2;\n');
  await writeFile(path.join(sender, 'package.json'), '{}\n');
  const made = cli(sender, 'handoff', 'create', '--out', packet, '--note', 'over to you');
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout, /2 uncommitted file\(s\) packed, 0 recorded check\(s\)/);
  assert.match(cli(sender, 'handoff', 'create', '--markdown').stdout, /^## Handoff[\s\S]*- `src\/a\.js`/);
  const loaded = cli(receiver, 'handoff', 'load', packet);
  assert.equal(loaded.status, 0, loaded.stderr);
  assert.match(loaded.stdout, /Applied, not committed: package\.json, src\/a\.js/);
  assert.match(loaded.stdout, /change what runs on its own: package\.json/);
  assert.equal(await readFile(path.join(receiver, 'src/a.js'), 'utf8'), 'export const a = 2;\n');
  const again = cli(receiver, 'handoff', 'load', packet);
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /uncommitted changes here/);
  assert.match(cli(sender, 'handoff', 'lod').stderr, /Unknown handoff action "lod"/);
});

test('the local packet lists every changed file and the newest check; a version 1 packet still loads', async t => {
  const { sender } = await clones(t);
  await writeFile(path.join(sender, 'src/a.js'), 'export const a = 2;\n');
  await writeFile(path.join(sender, 'config.yml'), 'level: 1\n');
  await recordCheck(sender, ['src/a.js'], 'fail');
  await recordCheck(sender, ['src/a.js'], 'pass');
  const packet = await createSessionHandoff(sender, { sessionId: 's' });
  assert.deepEqual([...packet.dirtyFiles].sort(), ['config.yml', 'src/a.js']);
  assert.deepEqual(packet.validationSummary, { receiptCount: 2, lastVerdict: 'pass', commit: git(sender, 'rev-parse', 'HEAD').trim() });
  assert.equal(packet.baseCommit, git(sender, 'rev-parse', 'HEAD').trim());

  const old = { schemaVersion: 1, sessionId: 'old', createdAt: '2026-11-01T00:00:00.000Z', dirtyFiles: ['src/a.js'], activeFlight: null };
  const file = path.join(sender, '.graphward/flight/session-handoff.json');
  await writeFile(file, JSON.stringify(old));
  assert.deepEqual(await getSessionHandoff(sender), old);
  assert.deepEqual(JSON.parse(cli(sender, 'handoff', 'get', file).stdout), old);
  await assert.rejects(loadPortableHandoff(sender, file), /version 1 handoff/);
  assert.ok(RECEIPT_SCHEMA_VERSION >= 1);
});
