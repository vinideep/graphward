/**
 * The five-command CLI: `graphward` (setup), status, update, verify, uninstall. Every older command
 * stays available as a hidden alias because installed hooks and skills call them.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli', 'index.js');
const run = (cwd, args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 180_000, env: { ...process.env, NO_COLOR: '1', CI: '' } });

async function project(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-simple-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src/a.ts'), 'export const a = 1;\n');
  await writeFile(path.join(root, 'src/b.ts'), 'import { a } from "./a.js";\nexport const b = a + 1;\n');
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init'); git('config', 'user.email', 't@t.co'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-m', 'base');
  return root;
}

test('with no arguments and no terminal, graphward prints the five-command help and writes nothing', async t => {
  const root = await project(t);
  const before = await readdir(root);
  const result = run(root, []);
  assert.equal(result.status, 0, result.stderr);
  for (const command of ['graphward status', 'graphward update', 'graphward verify', 'graphward uninstall']) assert.match(result.stdout, new RegExp(command));
  assert.doesNotMatch(result.stdout, /git-analysis|snapshot|user-profile/, 'advanced commands are not in the short help');
  assert.deepEqual(await readdir(root), before);
});

test('--help --all still documents the advanced commands', () => {
  const result = run(process.cwd(), ['--help', '--all']);
  assert.match(result.stdout, /freshness/);
  assert.match(result.stdout, /git-analysis/);
});

test('graphward --yes sets a project up; status, update and uninstall then work', async t => {
  const root = await project(t);
  const notYet = run(root, ['status']);
  assert.equal(notYet.status, 1);
  assert.match(notYet.stdout, /Not set up here yet/);

  const setup = run(root, ['--yes', '--lightweight', '--ide', 'claude-code']);
  assert.equal(setup.status, 0, setup.stdout + setup.stderr);
  assert.match(setup.stdout, /GraphWard is set up/);
  assert.match(setup.stdout, /Open Claude Code in this folder/);
  assert.doesNotMatch(setup.stdout, /\x1b\[/, 'no escape codes without a terminal');
  assert.ok(existsSync(path.join(root, '.graphward/install-manifest.json')));
  assert.ok(existsSync(path.join(root, '.graphward/graph/dependency-graph.json')));

  const status = run(root, ['status']);
  assert.equal(status.status, 0, status.stdout);
  assert.match(status.stdout, /All good/);
  const json = JSON.parse(run(root, ['status', '--json']).stdout);
  assert.ok(json.install, 'status --json keeps the machine-readable health report');

  const update = run(root, ['update']);
  assert.equal(update.status, 0, update.stdout + update.stderr);
  assert.match(update.stdout, /Everything is up to date/);
  assert.match(update.stdout, /2 source files mapped/);

  // Running graphward again in a set-up project updates instead of reinstalling.
  const again = run(root, ['--yes']);
  assert.equal(again.status, 0, again.stdout);
  assert.match(again.stdout, /Agent integration up to date/);

  const removed = run(root, ['uninstall', '.']);
  assert.equal(removed.status, 0, removed.stdout + removed.stderr);
  assert.ok(!existsSync(path.join(root, '.graphward/install-manifest.json')));
});

test('advanced commands keep working as hidden aliases', async t => {
  const root = await project(t);
  assert.equal(run(root, ['--yes', '--lightweight', '--ide', 'claude-code']).status, 0);
  const map = run(root, ['map', '.']);
  assert.equal(map.status, 0, map.stderr);
  const freshness = run(root, ['freshness', '.', '--json']);
  assert.equal(freshness.status, 0, freshness.stderr);
  assert.ok(JSON.parse(freshness.stdout).scores);
  const health = run(root, ['health', '.', '--json']);
  assert.ok(JSON.parse(health.stdout).install);
});

test('setup without questions downloads nothing and puts few files into the project', async t => {
  const root = await project(t);
  const setup = run(root, ['--yes', '--ide', 'claude-code']);
  assert.equal(setup.status, 0, setup.stdout + setup.stderr);
  assert.match(setup.stdout, /Search\s+built-in/);
  assert.doesNotMatch(setup.stdout, /download/i);
  const config = JSON.parse(await readFile(path.join(root, '.graphward/gw.config.json'), 'utf8'));
  assert.equal(config.providers.policy, 'native');
  const added = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).trim().split('\n');
  assert.ok(added.length <= 12, added.join('\n'));
  const skill = run(root, ['skill', 'impact-analysis-engine']);
  assert.match(skill.stdout, /^# Impact Analysis Engine/);
  assert.match(run(root, ['skill']).stdout, /^graph-engine /m);
  assert.notEqual(run(root, ['skill', 'no-such-skill']).status, 0);
});

test('the search of a project that is set up can be switched, and nothing else in its settings changes', async t => {
  const root = await project(t), config = path.join(root, '.graphward/gw.config.json');
  assert.equal(run(root, ['--yes', '--ide', 'claude-code']).status, 0);
  const before = JSON.parse(await readFile(config, 'utf8'));
  await writeFile(config, JSON.stringify({ ...before, providers: { ...before.providers, policy: 'auto' }, mine: 1 }));
  const switched = run(root, ['--yes', '--lightweight']);
  assert.equal(switched.status, 0, switched.stdout + switched.stderr);
  assert.match(switched.stdout, /Search: built-in only/);
  const after = JSON.parse(await readFile(config, 'utf8'));
  assert.equal(after.providers.policy, 'native');
  assert.deepEqual({ ...after, providers: { ...after.providers, policy: 'auto' } }, { ...before, providers: { ...before.providers, policy: 'auto' }, mine: 1 });
  assert.match(run(root, ['--yes', '--full', '--lightweight']).stderr, /Choose one/);
});

test('graphward without a terminal and without --yes refuses to guess', async t => {
  const root = await project(t);
  const result = run(root, ['--ide', 'codex']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr + result.stdout, /graphward --yes/);
  assert.ok(!existsSync(path.join(root, '.graphward')));
});
