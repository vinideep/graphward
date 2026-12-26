/**
 * Faults found on 2026-12-24 that kept GraphWard's help from reaching the agent, or blocked it:
 * hooks that fail closed, an old gate that survives updates, notes on messages nobody typed, clones
 * without a graph, a missing test program reported as failed tests, and a model never downloaded.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeCodeHookSettings, runHook } from '../dist/hooks/index.js';
import { typedPrompt } from '../dist/hooks/machine-messages.js';
import { GW_CONFIG_SCHEMA_VERSION, defaultGwConfig, loadGwConfig, migrateGwConfig, setProviderExpertMode } from '../dist/config/index.js';
import { GRAPH_REBUILD_MARKER, buildGraph } from '../dist/graph/index.js';
import { syncEngineeringKnowledge } from '../dist/orchestrators/change.js';
import { backgroundCwd, backgroundEnv } from '../dist/process/background.js';
import { withHostEnv } from '../dist/process/host-env.js';
import { runCceIndex } from '../dist/providers/cce.js';
import { readUserWords } from '../dist/spec/answers.js';
import { detectCheckCommands, missingRunner, runVerification } from '../dist/verify/index.js';
import { commandCovers } from '../dist/verify/observed-run.js';
import { narrowableCommand } from '../dist/verify/test-commands.js';
import { startBackgroundGraphBuild } from '../dist/context/preparation.js';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli', 'index.js');
const posix = { skip: process.platform === 'win32' ? 'POSIX check commands' : false };
const graphFile = root => path.join(root, '.graphward/graph/dependency-graph.json');
const modules = async root => JSON.parse(await readFile(graphFile(root), 'utf8')).nodes.filter(node => node.kind === 'module').length;
const git = (root, ...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });

async function project(t, files, hooks = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-arrives-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  for (const [file, text] of Object.entries({ '.gitignore': '.graphward/\n', ...files })) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ schemaVersion: 3, providers: { policy: 'native' }, hooks }));
  await writeFile(path.join(root, '.graphward/install-manifest.json'), JSON.stringify({ schemaVersion: 1 }));
  git(root, 'init'); git(root, 'config', 'user.email', 't@t.co'); git(root, 'config', 'user.name', 't'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base');
  return root;
}
const saved = async root => JSON.parse(await readFile(path.join(root, '.graphward/gw.config.json'), 'utf8'));
const save = (root, config) => writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify(config));

test('a hook that cannot start never blocks the agent', () => {
  const text = claudeCodeHookSettings();
  assert.match(text, /"onFailure": ?"continue"/);
  assert.doesNotMatch(text, /"onFailure": ?"block"/);
});

test('update switches off the gate an old installer wrote, once', async t => {
  const root = await project(t, { 'src/a.ts': 'export const a = 1;\n' });
  await save(root, { schemaVersion: 2, custom: 'kept', hooks: { taskGate: 'auto-low-risk', stopVerify: 'auto' } });
  assert.equal((await migrateGwConfig(root)).gateRemoved, true);
  const config = await saved(root);
  assert.deepEqual([config.schemaVersion, config.hooks.taskGate, config.hooks.stopVerify, config.custom], [GW_CONFIG_SCHEMA_VERSION, 'off', 'auto', 'kept']);
  // A gate the user sets again is their own choice and stays.
  await save(root, { ...config, hooks: { ...config.hooks, taskGate: 'auto-low-risk' } });
  assert.equal((await migrateGwConfig(root)).gateRemoved, undefined);
  assert.equal((await saved(root)).hooks.taskGate, 'auto-low-risk');
  // No installer ever wrote these: they were chosen by hand.
  for (const chosen of ['confirm', 'auto']) {
    await save(root, { schemaVersion: 2, hooks: { taskGate: chosen } });
    assert.equal((await migrateGwConfig(root)).gateRemoved, undefined);
    assert.deepEqual([(await saved(root)).schemaVersion, (await saved(root)).hooks.taskGate], [GW_CONFIG_SCHEMA_VERSION, chosen]);
  }
});

test('another settings write before the update does not make the old gate look chosen', async t => {
  const root = await project(t, { 'src/a.ts': 'export const a = 1;\n' });
  await save(root, { schemaVersion: 2, hooks: { taskGate: 'auto-low-risk' } });
  await setProviderExpertMode(root, true);
  assert.equal((await loadGwConfig(root)).schemaVersion, 2);
  assert.equal((await migrateGwConfig(root)).gateRemoved, true);
  assert.equal((await saved(root)).providers.exposeRawMcp, true);
  assert.equal(defaultGwConfig({ hooks: { taskGate: 'confirm' } }).schemaVersion, GW_CONFIG_SCHEMA_VERSION);
});

test('graphward update tells the user the old gate is gone', async t => {
  const root = await project(t, { 'src/a.ts': 'export const a = 1;\n', 'package.json': '{"name":"demo"}' });
  await rm(path.join(root, '.graphward'), { recursive: true });
  const env = { ...process.env, NO_COLOR: '1' }; delete env.NODE_TEST_CONTEXT;
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', env });
  const setup = run('--yes', '--lightweight', '--ide', 'claude-code');
  assert.equal(setup.status, 0, setup.stdout + setup.stderr);
  const config = await saved(root);
  await save(root, { ...config, schemaVersion: 2, hooks: { ...config.hooks, taskGate: 'auto-low-risk' } });
  const update = run('update', '--yes');
  assert.match(update.stdout, /approval gate an earlier GraphWard version set up here is now off/);
  assert.equal((await saved(root)).hooks.taskGate, 'off');
  assert.doesNotMatch(run('update', '--yes').stdout, /approval gate/);
  // Only the settings were committed: setup runs instead of update, and says it too.
  await save(root, { ...config, schemaVersion: 2, hooks: { ...config.hooks, taskGate: 'auto-low-risk' } });
  await rm(path.join(root, '.graphward/install-manifest.json'));
  assert.match(run('--yes', '--lightweight', '--ide', 'claude-code').stdout, /approval gate an earlier GraphWard version set up here is now off/);
});

test('typedPrompt keeps what a person wrote and drops what the host wrote', () => {
  for (const text of [
    '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>\nRead the output file to retrieve the result.',
    '<scheduled-task name="nightly">Refactor the parser</scheduled-task>',
    '<bash-input>npm test</bash-input>',
    '<local-command-stdout>ok</local-command-stdout>',
    '<ci-monitor-event>checks failed</ci-monitor-event>',
    '[SYSTEM NOTIFICATION - NOT USER INPUT]\nA background agent finished.',
    '<system-reminder>The date changed.</system-reminder>',
    '<system-reminder>x</system-reminder>\n<task-notification>y</task-notification>',
  ]) assert.equal(typedPrompt(text), undefined, text);
  assert.equal(typedPrompt('<system-reminder>The date changed.</system-reminder>\n\nfix the login bug'), 'fix the login bug');
  for (const text of ['fix the login bug', '/graphward feature add export', '<Button> renders twice, fix it', '<pasted_content>log</pasted_content> why?', 'why did <task-notification> get a note?', '[system] prefix is missing', '']) assert.equal(typedPrompt(text), text);
});

test('messages nobody typed get no note and are not recorded as the user\'s words', async t => {
  const root = await project(t, { 'src/parser.ts': 'export function parseInvoice(text: string) {\n  return text.trim();\n}\n' }, { promptContext: 'auto', promptTriage: 'auto' });
  await buildGraph(root, { write: true });
  const send = prompt => runHook('user-prompt-submit', root, { session_id: 's', prompt }, 'claude-code');
  const request = 'Fix parseInvoice in src/parser.ts so it returns null for empty text';
  assert.deepEqual(await send(`<task-notification>\n<summary>${request}</summary>\n</task-notification>`), { exitCode: 0 });
  assert.deepEqual(await readUserWords(root), undefined, 'nothing recorded');
  await send(`<system-reminder>The date changed.</system-reminder>\n${request}`);
  assert.deepEqual((await readUserWords(root)).map(entry => entry.text), [request], 'only the typed part is recorded');
});

test('an update after a clone maps every file, not only the changed ones', async t => {
  const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`src/m${i}.ts`, `export const v${i} = ${i};\n`]));
  const root = await project(t, files);
  await writeFile(path.join(root, 'src/m0.ts'), 'export const v0 = 10;\n');
  assert.equal(existsSync(graphFile(root)), false);
  await syncEngineeringKnowledge(root);
  assert.equal(await modules(root), 6);
  // `update --yes` skips the knowledge sync, but not a missing graph.
  await rm(graphFile(root));
  await rm(path.join(root, '.graphward/install-manifest.json'));
  const env = { ...process.env, NO_COLOR: '1' }; delete env.NODE_TEST_CONTEXT;
  const update = spawnSync(process.execPath, [cli, 'update', '--yes', '--ide', 'claude-code'], { cwd: root, encoding: 'utf8', env });
  assert.equal(update.status, 0, update.stdout + update.stderr);
  assert.equal(await modules(root), 6);
  // The same through the incremental path a hook uses.
  await rm(graphFile(root));
  await buildGraph(root, { update: true, files: ['src/m0.ts'], write: true });
  assert.equal(await modules(root), 6);
});

test('an update picks up files that a pull changed', async t => {
  const root = await project(t, { 'src/a.ts': 'export const a = 1;\n' });
  await buildGraph(root, { write: true });
  await writeFile(path.join(root, 'src/b.ts'), 'export const b = 1;\n');
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'pulled');
  await writeFile(path.join(root, 'src/a.ts'), 'export const a = 2;\n');
  await syncEngineeringKnowledge(root);
  assert.equal(await modules(root), 2);
});

test('the first session in a clone builds the missing graph in the background', async t => {
  const root = await project(t, { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'import { a } from "./a.js";\nexport const b = a;\n' });
  const env = { ...process.env, GRAPHWARD_NO_HOOK_DAEMON: '1' }; delete env.NODE_TEST_CONTEXT;
  const started = spawnSync(process.execPath, [cli, 'hook', 'session-start', '--host', 'claude-code'], { cwd: root, encoding: 'utf8', env: { ...env, CLAUDE_PROJECT_DIR: root }, input: JSON.stringify({ session_id: 's', cwd: root, source: 'startup' }) });
  assert.equal(started.status, 0, started.stderr);
  const end = Date.now() + 30_000;
  while (!existsSync(graphFile(root)) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await modules(root), 2);
  const job = JSON.parse(await readFile(path.join(root, GRAPH_REBUILD_MARKER), 'utf8').catch(() => '{}'));
  while (job.pid && Date.now() < end) { try { process.kill(job.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 100)); }
});

test('background jobs do not hold the project folder', () => {
  assert.ok(existsSync(backgroundCwd()));
  assert.equal(backgroundCwd(), homedir());
  const env = withHostEnv({ GW_PROVIDER_HOME: '.cache/tools' }, () => backgroundEnv(path.resolve('/work/app'), { EXTRA: '1' }));
  assert.deepEqual(env, { GW_PROVIDER_HOME: path.resolve('/work/app/.cache/tools'), EXTRA: '1' });
});

test('a background graph build that failed is not started again by every prompt', async t => {
  const root = await project(t, { 'src/a.ts': 'export const a = 1;\n' });
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  await mkdir(path.dirname(path.join(root, GRAPH_REBUILD_MARKER)), { recursive: true });
  await writeFile(path.join(root, GRAPH_REBUILD_MARKER), JSON.stringify({ pid: gone }));
  assert.match(await startBackgroundGraphBuild(root), /did not finish/);
  assert.equal(JSON.parse(await readFile(path.join(root, GRAPH_REBUILD_MARKER), 'utf8')).pid, gone, 'no new job');
  // Any full build that succeeds clears it; one that fails leaves it.
  await buildGraph(root, { write: true });
  assert.equal(existsSync(path.join(root, GRAPH_REBUILD_MARKER)), false);
  await rm(path.join(root, '.graphward/graph'), { recursive: true });
  await writeFile(path.join(root, '.graphward/graph'), 'a file where the folder belongs');
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  await withHostEnv(env, () => startBackgroundGraphBuild(root));
  const { pid } = JSON.parse(await readFile(path.join(root, GRAPH_REBUILD_MARKER), 'utf8'));
  const end = Date.now() + 30_000;
  for (;;) { try { process.kill(pid, 0); } catch { break; } assert.ok(Date.now() < end, 'the build ends'); await new Promise(resolve => setTimeout(resolve, 100)); }
  assert.match(await startBackgroundGraphBuild(root), /did not finish/);
  assert.equal(JSON.parse(await readFile(path.join(root, GRAPH_REBUILD_MARKER), 'utf8')).pid, pid, 'the failed build is not repeated at once');
});

test('missingRunner names a check\'s own missing program and nothing else', () => {
  const run = (command, outputTail, exitCode = 127) => missingRunner({ command, outputTail, exitCode });
  assert.equal(run('pytest tests/test_a.py', '/bin/sh: pytest: command not found\n'), 'pytest');
  assert.equal(run('pytest tests/test_a.py', '/bin/sh: line 1: pytest: command not found\n'), 'pytest');
  assert.equal(run('pytest tests/test_a.py', '/bin/sh: 1: pytest: not found\n'), 'pytest');
  assert.equal(run('npm test', '\n> demo@1.0.0 test\n> vitest run\n\nsh: vitest: command not found\n'), 'vitest');
  assert.equal(run('python3 -m pytest', '/usr/bin/python3: No module named pytest\n', 1), 'pytest');
  assert.equal(run('pytest', "'pytest' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n", 1), 'pytest');
  assert.equal(run('uv run pytest', 'error: Failed to spawn: `pytest`\n  Caused by: No such file or directory (os error 2)\n', 2), 'pytest');
  assert.equal(run('.venv/bin/pytest', '/bin/sh: .venv/bin/pytest: /old/python: bad interpreter: No such file or directory\n', 126), '.venv/bin/pytest');
  // Real failures: the tests ran, or the project's own script is gone.
  assert.equal(run('pytest', "E   ModuleNotFoundError: No module named 'app'\n1 failed\n", 1), undefined);
  assert.equal(run('npm test', '\n> demo@1.0.0 test\n> ./run.sh\n\n./run.sh: line 3: ffmpeg: command not found\n'), undefined);
  assert.equal(run('npm test', '\n> demo@1.0.0 test\n> ./run.sh\n\nsh: 1: ./run.sh: not found\n'), undefined);
  assert.equal(run('pytest', '', 1), undefined);
  // A tool that a test calls is missing: that test failed, whatever the output looks like.
  assert.equal(run('.venv/bin/pytest tests/test_a.py', '>       subprocess.check_call("ffmpeg -i a b", shell=True)\n/bin/sh: ffmpeg: command not found\n1 failed in 0.1s\n', 1), undefined);
  assert.equal(run('.venv/bin/pytest tests/test_a.py', '>       subprocess.check_call("ffmpeg -i a b", shell=True)\n/bin/sh: ffmpeg: command not found\n'), undefined);
  assert.equal(run('npm test', '\n> demo@1.0.0 test\n> node --test\n\nsh: node: command not found\nnot ok 1 - starts\n# fail 1\n', 1), undefined);
  assert.equal(run('npm test', '\n> demo@1.0.0 test\n> node run.js\n\nsh: node: command not found\n', 1), undefined, 'the shell reports its own missing program with 127');
  assert.equal(run('npm test', '\n> demo@1.0.0 test\n> vitest run --reporter ffmpeg\n\nsh: ffmpeg: command not found\n'), undefined, 'an argument is not the program');
  assert.equal(run('node run.js ; cleanup tmp', 'Error: add is broken\n/bin/sh: cleanup: command not found\n'), undefined, 'runs after the tests, also when they failed');
  assert.equal(run('node run.js || notify fail', 'Error: add is broken\n/bin/sh: notify: command not found\n'), undefined);
  assert.equal(run('npm test', '\n> demo@1.0.0 test\n> node run.js; cleanup\n\nboom\nsh: cleanup: command not found\n'), undefined);
  assert.equal(run('bundle exec rspec', '3 examples, 1 failure\nbundler: command not found: rspec\n'), undefined);
  assert.equal(run('mocha test', '  1) adds\nAssertionError: 1 == 2\nsh: mocha: command not found\n'), undefined);
  assert.equal(run('npm test', '\n> demo@1.0.0 test\n> tsc && vitest run\n\nsh: vitest: command not found\n'), 'vitest', 'a build before the tests');
  // The words other tools use.
  assert.equal(run('yarn test', 'yarn run v1.22.22\n$ mocha test\n/bin/sh: mocha: command not found\nerror Command failed with exit code 127.\n'), 'mocha');
  assert.equal(run('poetry run pytest', 'Command not found: pytest\n', 1), 'pytest');
  assert.equal(run('bundle exec rspec', 'bundler: command not found: rspec\nInstall missing gem executables with `bundle install`\n'), 'rspec');
  assert.equal(run('.venv/bin/pytest', '/bin/sh: line 1: .venv/bin/pytest: cannot execute: required file not found\n'), '.venv/bin/pytest');
  assert.equal(run('npx vitest run a.test.ts', 'npm error npx canceled due to missing packages and no YES option: ["vitest@5.1.2"]\n', 1), 'vitest');
  assert.equal(run('pytest', 'pytest: command not found', 0), undefined);
});

test('a test program this machine lacks is reported once, not as failing tests', posix, async t => {
  const root = await project(t, {
    'pyproject.toml': '[project]\nname = "demo"\nversion = "1"\n',
    'app/__init__.py': '', 'app/calc.py': 'def add(a, b):\n    return a + b\n',
    'tests/test_calc.py': 'from app.calc import add\n\ndef test_add():\n    assert add(1, 2) == 3\n',
  }, { stopVerify: 'auto', verifyScope: 'affected', requireValidationOnStop: true });
  await buildGraph(root, { write: true });
  // A PATH with git and nothing else: the machine has no pytest.
  const bin = path.join(root, '.graphward/bin');
  await mkdir(bin);
  await symlink(execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(), path.join(bin, 'git'));
  const turn = async (session, body) => {
    await writeFile(path.join(root, 'app/calc.py'), body);
    await runHook('post-tool-use', root, { session_id: session, tool_name: 'Edit', tool_input: { file_path: path.join(root, 'app/calc.py') } }, 'claude-code');
    const { stdout } = await withHostEnv({ ...process.env, PATH: bin }, () => runHook('stop', root, { session_id: session }, 'claude-code'));
    return stdout ? JSON.parse(stdout) : {};
  };
  const first = await turn('s', 'def add(a, b):\n    return b + a\n');
  assert.equal(first.decision, undefined, JSON.stringify(first));
  assert.match(first.systemMessage, /`pytest` is not installed here/);
  assert.deepEqual(await turn('s', 'def add(a, b):\n    return (a + b)\n'), {}, 'once per session');
  assert.match((await turn('other', 'def add(a, b):\n    return (b + a)\n')).systemMessage, /not installed here/);
  // Once the program is there, the same files are tested: the earlier result is not repeated.
  await writeFile(path.join(bin, 'pytest'), '#!/bin/sh\necho "FAILED tests/test_calc.py::test_add"; echo "1 failed in 0.01s"; exit 1\n');
  await chmod(path.join(bin, 'pytest'), 0o755);
  const again = await turn('third', 'def add(a, b):\n    return (b + a)\n');
  assert.equal(again.decision, 'block', JSON.stringify(again));
  assert.match(again.reason, /test_add/);
});

test('a missing linter does not turn passed tests into "not tested"', posix, async t => {
  const root = await project(t, {
    'package.json': JSON.stringify({ name: 'demo', type: 'module', scripts: { lint: 'gw-absent-linter src', test: 'node --test test/*.test.js' } }),
    'src/calc.js': 'export const add = (a, b) => a + b;\n',
    'test/calc.test.js': 'import test from "node:test";\nimport assert from "node:assert";\nimport { add } from "../src/calc.js";\ntest("adds", () => assert.equal(add(1, 2), 3));\n',
  }, { stopVerify: 'auto', verifyScope: 'affected', requireValidationOnStop: true });
  await buildGraph(root, { write: true });
  await writeFile(path.join(root, 'src/calc.js'), 'export const add = (a, b) => b + a;\n');
  await runHook('post-tool-use', root, { session_id: 's', tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/calc.js') } }, 'claude-code');
  const { stdout } = await runHook('stop', root, { session_id: 's' }, 'claude-code');
  assert.match(JSON.parse(stdout).systemMessage, /The affected tests passed, but `npm run lint` failed/);
});

test('pytest comes from the project\'s own virtual environment', async t => {
  const windows = process.platform === 'win32';
  const root = await project(t, { 'pyproject.toml': '[project]\nname = "demo"\n' });
  assert.deepEqual(await detectCheckCommands(root), ['pytest']);
  const file = path.join(root, windows ? '.venv/Scripts/pytest.exe' : '.venv/bin/pytest');
  await mkdir(path.dirname(file), { recursive: true });
  const python = path.join(path.dirname(file), windows ? 'python.exe' : 'python');
  await writeFile(file, `#!${python}\n`); await chmod(file, 0o755);
  assert.deepEqual(await detectCheckCommands(root), ['pytest'], 'an environment without its Python is not used');
  await writeFile(python, '');
  const command = windows ? '.venv\\Scripts\\pytest' : '.venv/bin/pytest';
  assert.deepEqual(await detectCheckCommands(root), [command]);
  assert.match((await narrowableCommand(root, command)).narrow(['tests/test_a.py']), /pytest ["']?tests\/test_a\.py/);
  assert.ok(await narrowableCommand(root, '.venv\\Scripts\\pytest'), 'the Windows form runs selected files too');
  if (!windows) {
    await writeFile(file, '#!/moved/away/.venv/bin/python\n');
    assert.deepEqual(await detectCheckCommands(root), ['pytest'], 'a copied environment names a Python that is gone');
    await writeFile(file, `#!/bin/sh\n${"'".repeat(3)}exec' "/moved away/.venv/bin/python" "$0" "$@"\n`);
    assert.deepEqual(await detectCheckCommands(root), ['pytest']);
    await writeFile(file, `#!/bin/sh\n${"'".repeat(3)}exec' "${python}" "$0" "$@"\n`);
    assert.deepEqual(await detectCheckCommands(root), [command]);
  }
  // An agent that activated the environment ran the same program.
  const plan = { commands: [`${command} tests/test_a.py`], tests: ['tests/test_a.py'], replacements: { [command]: `${command} tests/test_a.py` } };
  assert.equal(commandCovers(root, 'pytest tests/test_a.py', plan, [command], () => false), true);
  assert.equal(commandCovers(root, 'pytest tests/test_b.py', plan, [command], () => false), false);
});

test('checks run with the environment of the session that asked', posix, async t => {
  const root = await project(t, { 'src/a.ts': 'export const a = 1;\n' }, { verifyCommands: ['test "$GW_ASKING_SESSION" = second'] });
  const { record } = await withHostEnv({ ...process.env, GW_ASKING_SESSION: 'second' }, () => runVerification(root, {}));
  assert.equal(record.verdict, 'pass');
});

test('the first index on a machine may download the search model; later ones stay offline', async t => {
  const root = await project(t, { 'src/main.ts': 'export const main = true;\n' });
  await save(root, { schemaVersion: 3, providers: { policy: 'auto' } });
  const providerHome = path.join(root, '.graphward/provider-home');
  const environments = [], progress = [];
  let exitCode = 0, failure = '';
  let timedOut = false;
  const runner = async request => {
    if (request.args?.[0] === '--version') return { command: request.command, args: request.args, exitCode: 0, stdout: 'cce 0.4.25', stderr: '', timedOut: false };
    environments.push(request.env);
    return { command: request.command, args: request.args ?? [], exitCode, stdout: 'ok', stderr: failure, timedOut };
  };
  const clean = { ...process.env }; delete clean.HF_HUB_OFFLINE; delete clean.TRANSFORMERS_OFFLINE;
  const index = () => withHostEnv(clean, () => runCceIndex(root, { runner, providerHome, force: true, onProgress: message => progress.push(message) }));
  assert.equal((await index()).ok, true);
  assert.equal(environments[0].HF_HUB_OFFLINE, undefined);
  assert.ok(progress.some(message => /downloading the search model/.test(message)));

  exitCode = 1;
  for (const [stderr, reason] of [
    ['requests.exceptions.ConnectionError: Max retries exceeded\nRuntimeError: Failed to load embedding model', /could not be downloaded from huggingface\.co/],
    ["RuntimeError: Failed to load embedding model 'x'.", /could not be loaded; it may not have been downloaded\. RuntimeError/],
    ['ImportError: DLL load failed while importing onnxruntime', /^Indexing failed: ImportError: DLL load failed/],
  ]) {
    failure = stderr;
    const result = await index();
    assert.match(result.reason, reason);
    assert.ok(result.status.message.includes(stderr.split('\n').pop()), 'the real error is kept');
  }
  failure = ''; timedOut = true;
  assert.match((await index()).reason, /^Indexing was stopped after 15 minutes: /);
  exitCode = 0; timedOut = false; environments.length = 1;

  await save(root, { schemaVersion: 3, providers: { policy: 'auto', offline: true } });
  const refused = await index();
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /providers\.offline is on/);
  assert.equal(refused.retry, false);
  assert.equal(environments.length, 1, 'nothing started');

  await save(root, { schemaVersion: 3, providers: { policy: 'auto' } });
  const snapshot = path.join(providerHome, 'cce/models/models--org--model/snapshots/abc');
  await mkdir(snapshot, { recursive: true });
  await writeFile(path.join(snapshot, 'model.onnx'), 'x');
  assert.equal((await index()).ok, true);
  assert.equal(environments[1].HF_HUB_OFFLINE, undefined, 'an interrupted download is completed');
  for (const file of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json']) await writeFile(path.join(snapshot, file), '{}');
  assert.equal((await index()).ok, true);
  assert.equal(environments[2].HF_HUB_OFFLINE, '1');

  // Another process is indexing: a second one would empty the shared workspace under it.
  await writeFile(path.join(root, '.graphward/providers/cce/background.json'), JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString(), logPath: 'x' }));
  const second = await index();
  assert.deepEqual([second.ok, second.background], [false, true]);
  assert.equal(environments.length, 3);
});

test('update names the files that changed meanwhile and what no longer matches', async () => {
  const { changedDuringUpdate, outdatedReferences } = await import('../dist/cli/setup-flow.js');
  assert.equal(changedDuringUpdate(['docs/release.md']), 'Changed during the update: docs/release.md. Built-in search covers it until the next update.');
  assert.match(changedDuringUpdate(['a', 'b', 'c', 'd', 'e']), /: a, b, c and 2 more\. .* covers them/);
  const results = [...Array(3)].map(() => ({ file: 'src/service.py', status: 'stale' })).concat({ file: 'src/b.py', status: 'stale' }, { file: 'src/c.py', status: 'relocated' });
  assert.equal(outdatedReferences({ drift: 0 }, { checked: 10134, stale: 4, results }), `${(4).toLocaleString()} of ${(10134).toLocaleString()} code references in the knowledge documents no longer match the code (3 of them to src/service.py). Ask your agent to "sync GraphWard".`);
  assert.equal(outdatedReferences({ drift: 1 }, { checked: 9, stale: 0, results: [] }), '1 file named in the knowledge documents no longer exists. Ask your agent to "sync GraphWard".');
});

test('a knowledge document that cites the generated module map is not outdated when the map is rewritten', async t => {
  const { recordEvidenceHashes, checkEvidenceHashes } = await import('../dist/evidence/index.js');
  const root = await mkdtemp(path.join(tmpdir(), 'gw-unit-generated-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const directory of ['src', '.graphward/knowledge-base', '.graphward/context']) await mkdir(path.join(root, directory), { recursive: true });
  const map = path.join(root, '.graphward/context/module-map.md'), code = path.join(root, 'src/a.ts');
  await writeFile(map, 'one\n'); await writeFile(code, 'export const a = 1;\n');
  await writeFile(path.join(root, '.graphward/knowledge-base/01-structure.md'), '# Structure\n\nSee `.graphward/context/module-map.md` and `src/a.ts:1`.\n');
  await recordEvidenceHashes(root);
  const cited = (await checkEvidenceHashes(root)).results.map(result => result.file);
  assert.ok(cited.includes('.graphward/context/module-map.md') && cited.includes('src/a.ts'), `both are cited: ${cited}`);
  await writeFile(map, 'two\n');
  let report = await checkEvidenceHashes(root);
  assert.equal(report.stale, 0); assert.equal(report.documentDrift, 0);
  await writeFile(code, 'export const b = 2;\n');
  report = await checkEvidenceHashes(root);
  assert.equal(report.stale, 1); assert.equal(report.documentDrift, 1);
});
