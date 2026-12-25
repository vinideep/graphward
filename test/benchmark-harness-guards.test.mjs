/**
 * Guards in the A/B harness (benchmark/ab-2026-11/run.mjs) that stop a run measuring the wrong
 * thing: the graders' answers inside the agent's project, a GraphWard arm without its hooks, and a
 * dependency graph older than the snapshot. No model is called.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyArm, dropBenchmarkFiles, freezeTool, graphProblem, hookProblem, prepareRunDir, stopBackgroundVerify, toolRoot } from '../benchmark/ab-2026-11/run.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'dist/cli/index.js');
for (const name of Object.keys(process.env)) if (name.startsWith('AB_')) delete process.env[name];

const EVENTS = ['session-start', 'user-prompt-submit', 'pre-tool-use', 'post-tool-use', 'stop'];
const settings = (events = EVENTS, script = CLI) => ({
  hooks: Object.fromEntries(events.map(event => [event, [{ hooks: [{ type: 'command', command: `'${process.execPath}' '${script}' hook ${event} --host claude-code` }] }]])),
});

async function write(root, files) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), typeof content === 'string' ? content : JSON.stringify(content));
  }
}

async function tempDir(t, prefix) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** A scratch folder whose base is a tiny GraphWard-installed project with a current graph. */
async function scratchWithBase(t, extra = {}) {
  const scratch = await tempDir(t, 'gw-ab-');
  const base = path.join(scratch, 'base');
  await write(base, {
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': 'import { a } from "./a.js";\nexport const b = a + 1;\n',
    '.mcp.json': { mcpServers: { graphward: { command: 'node', args: [] }, other: { command: 'x' } } },
    '.claude/settings.json': settings(),
    ...extra,
  });
  execFileSync(process.execPath, [CLI, 'map', base], { stdio: 'ignore' });
  return { scratch, base };
}

test('the snapshot drops the benchmark folder and the tests that import it, nothing else', async t => {
  const root = await tempDir(t, 'gw-drop-');
  await write(root, {
    'benchmark/ab-2026-11/tasks.mjs': 'export const TASKS = {};\n',
    'test/harness.test.mjs': "import { applyArm } from '../benchmark/ab-2026-11/run.mjs';\n",
    'test/product.test.mjs': "import { x } from '../dist/x.js';\n// see benchmark/README\n",
    'src/index.ts': 'export {};\n',
  });
  assert.deepEqual(dropBenchmarkFiles(root), ['benchmark/', 'test/harness.test.mjs']);
  assert.equal(existsSync(path.join(root, 'benchmark')), false);
  assert.equal(existsSync(path.join(root, 'test/product.test.mjs')), true);
  assert.deepEqual(dropBenchmarkFiles(root), []);
});

test('a GraphWard arm needs every hook, each running a script that exists', async t => {
  const root = await tempDir(t, 'gw-hooks-');
  assert.match(hookProblem(root), /missing or unreadable/);
  await write(root, { '.claude/settings.json': {} });
  assert.match(hookProblem(root), /no GraphWard session-start, user-prompt-submit, pre-tool-use, post-tool-use, stop hook/);
  await write(root, { '.claude/settings.json': settings(EVENTS.filter(event => event !== 'stop')) });
  assert.match(hookProblem(root), /no GraphWard stop hook/);
  await write(root, { '.claude/settings.json': settings(EVENTS, path.join(root, 'gone/index.js')) });
  assert.match(hookProblem(root), /gone[\\/]index\.js, which does not exist/);
  await write(root, { '.claude/settings.json': settings() });
  assert.equal(hookProblem(root), undefined);
});

test('a graph is accepted only while it describes the files', async t => {
  const { base } = await scratchWithBase(t);
  assert.equal(await graphProblem(base), undefined);
  await writeFile(path.join(base, 'src/b.ts'), 'export const b = 2;\n');
  assert.match(await graphProblem(base), /older than 1 file\(s\): src\/b\.ts/);
  await rm(path.join(base, '.graphward/graph'), { recursive: true });
  assert.match(await graphProblem(base), /no dependency graph/);
});

test('a run directory is refused when the base holds the graders\' answers or the arm lacks hooks', async t => {
  const leaked = await scratchWithBase(t, { 'benchmark/ab-2026-11/tasks.mjs': 'export const TASKS = {};\n' });
  await assert.rejects(prepareRunDir(leaked.scratch, 'baseline', {}, path.join(leaked.scratch, 'runs/x')), /graders' answers/);

  const noHooks = await scratchWithBase(t, { '.claude/settings.json': {} });
  await assert.rejects(prepareRunDir(noHooks.scratch, 'graphward', {}, path.join(noHooks.scratch, 'runs/x')), /without GraphWard's hooks/);
  // The arm that removes hooks on purpose, and the plain arm, do not need them.
  await prepareRunDir(noHooks.scratch, 'graphward-nohooks', {}, path.join(noHooks.scratch, 'runs/y'));
  await prepareRunDir(noHooks.scratch, 'baseline', {}, path.join(noHooks.scratch, 'runs/z'));
});

test('a stale graph is refused unless a current graph-cache replaces it; a stale cache is not used', async t => {
  const { scratch, base } = await scratchWithBase(t);
  const current = await readFile(path.join(base, '.graphward/graph/dependency-graph.json'), 'utf8');
  // The base's graph is from before b.ts changed; the cache matches the base as it is now.
  await writeFile(path.join(base, 'src/b.ts'), 'export const b = 2;\n');
  const stale = current;
  execFileSync(process.execPath, [CLI, 'map', base], { stdio: 'ignore' });
  await mkdir(path.join(scratch, 'graph-cache'), { recursive: true });
  for (const file of ['dependency-graph.json', 'source-hashes.json']) await writeFile(path.join(scratch, 'graph-cache', file), await readFile(path.join(base, '.graphward/graph', file)));
  await writeFile(path.join(base, '.graphward/graph/dependency-graph.json'), stale);

  const dir = path.join(scratch, 'runs/plain-reuse-off');
  await assert.rejects(prepareRunDir(scratch, 'graphward', {}, dir), /graph is older than|cannot be shown current/);

  process.env.AB_REUSE_INDEX = '1';
  t.after(() => { delete process.env.AB_REUSE_INDEX; });
  const reused = path.join(scratch, 'runs/reuse');
  await prepareRunDir(scratch, 'graphward', {}, reused);
  assert.equal(await graphProblem(reused), undefined);
  assert.equal(existsSync(path.join(reused, '.graphward/graph-base')), false);
  assert.match(execFileSync('git', ['log', '--oneline'], { cwd: reused, encoding: 'utf8' }), /snapshot/);

  // A cache from yet another snapshot does not help: the run is refused rather than measured stale.
  await writeFile(path.join(base, 'src/a.ts'), 'export const a = 3;\n');
  await assert.rejects(prepareRunDir(scratch, 'graphward', {}, path.join(scratch, 'runs/stale-cache')), /graph is older than|cannot be shown current/);
  process.env.AB_ALLOW_STALE_GRAPH = '1';
  t.after(() => { delete process.env.AB_ALLOW_STALE_GRAPH; });
  await prepareRunDir(scratch, 'graphward', {}, path.join(scratch, 'runs/allowed'));
});

test('a scratch folder measures its own frozen copy of GraphWard, so the repository can be rebuilt mid-run', { skip: process.platform === 'win32' && 'the benchmark runs on macOS and Linux' }, async t => {
  const scratch = await tempDir(t, 'gw-tool-');
  assert.equal(toolRoot(scratch), REPO);
  const frozen = freezeTool(scratch);
  assert.equal(toolRoot(scratch), frozen);
  for (const file of ['package.json', 'dist/cli/index.js', 'dist/mcp/cli.js', 'dist/runtime-identity.json', 'templates']) assert.ok(existsSync(path.join(frozen, file)), file);
  // The copy passes GraphWard's own build-integrity check and runs.
  assert.match(execFileSync(process.execPath, [path.join(frozen, 'dist/cli/index.js'), '--version'], { encoding: 'utf8' }), /\d+\.\d+\.\d+/);
  const dir = path.join(scratch, 'runs/x');
  await write(dir, { '.mcp.json': { mcpServers: { graphward: { command: 'node', args: [] } } } });
  applyArm(dir, 'graphward');
  const mcp = JSON.parse(await readFile(path.join(dir, '.mcp.json'), 'utf8'));
  assert.deepEqual(mcp.mcpServers.graphward.args, [path.join(frozen, 'dist/mcp/cli.js'), dir]);
  // A base copied from another scratch carries that scratch's hook paths (round 18 measured the new
  // MCP server with round 17's hooks): the arm's hooks must run this scratch's copy too.
  const other = freezeTool(await tempDir(t, 'gw-tool-other-'));
  const settings = { hooks: Object.fromEntries(['session-start', 'user-prompt-submit', 'pre-tool-use', 'post-tool-use', 'stop'].map(event => [event, [{ hooks: [{ type: 'command', command: `'/usr/bin/node' '${path.join(other, 'dist/cli/index.js')}' hook ${event} --host claude-code` }] }]])) };
  await write(dir, { '.mcp.json': { mcpServers: { graphward: { command: 'node', args: [] } } }, '.claude/settings.json': settings });
  assert.equal(hookProblem(dir), undefined);
  assert.match(hookProblem(dir, frozen), /not this scratch's/);
  applyArm(dir, 'graphward');
  assert.equal(hookProblem(dir, frozen), undefined);
  assert.doesNotMatch(await readFile(path.join(dir, '.claude/settings.json'), 'utf8'), new RegExp(path.basename(path.dirname(other))));
});

test("a background verify left by a run is ended before grading, and only that run's", { skip: process.platform === 'win32' && 'the benchmark runs on macOS and Linux' }, async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'gw-bg-'));
  const dirs = [path.join(parent, 'a'), path.join(parent, 'b')];
  const children = dirs.map(dir => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'cli.js', 'verify', dir], { stdio: 'ignore' }));
  try {
    await Promise.all(children.map(child => new Promise(resolve => child.once('spawn', resolve))));
    const ended = new Promise(resolve => children[0].once('exit', (_code, signal) => resolve(signal)));
    assert.equal(await stopBackgroundVerify(dirs[0]), 1);
    assert.equal(await ended, 'SIGTERM');
    assert.equal(children[1].exitCode ?? children[1].signalCode, null);
    assert.equal(await stopBackgroundVerify(dirs[0]), 0);
  } finally {
    for (const child of children) child.kill('SIGKILL');
    await rm(parent, { recursive: true, force: true });
  }
});
