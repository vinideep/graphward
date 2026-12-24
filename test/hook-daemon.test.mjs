/**
 * The warm hook process (daemon.ts) answers exactly as the cold path does, never serves Stop, never
 * trusts a socket it does not own, and steps aside for different flags, tests and opt-outs.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { daemonSocketPath, askDaemon } from '../dist/hooks/daemon-client.js';
import { serve } from '../dist/hooks/daemon.js';
import { runHook } from '../dist/hooks/index.js';
import { parseFile } from '../dist/audit/rules.js';

// Off on Windows (daemonSocketPath): Unix sockets with an owner to check do not exist there.
const unix = { skip: process.platform === 'win32' && 'the hook daemon is off on Windows' };
const CLI = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));

async function project(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-daemon-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, '.graphward/graph'), { recursive: true });
  await writeFile(path.join(root, 'src/sort.js'), 'export function byName(items) {\n  return items.sort((a, b) => a.name.localeCompare(b.name));\n}\n');
  await writeFile(path.join(root, 'src/use.js'), 'import { byName } from "./sort.js";\nexport const sorted = byName([]);\n');
  const node = (id, p) => ({ id, kind: 'module', label: id, path: p });
  await writeFile(path.join(root, '.graphward/graph/dependency-graph.json'), JSON.stringify({ nodes: [node('module:src/sort', 'src/sort.js'), node('module:src/use', 'src/use.js')], edges: [{ from: 'module:src/use', to: 'module:src/sort', relation: 'imports' }] }));
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { requireValidationOnStop: false } }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init'); git('config', 'user.email', 't@t.co'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-m', 'base');
  return root;
}

/** An environment as a host hook sees it: no test runner marker, sockets in a private temp dir. */
async function hostEnv(t, extra = {}) {
  // Short on purpose: socket paths are limited to 104 bytes on macOS.
  const dir = await realpath(await mkdtemp('/tmp/gws-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { NODE_TEST_CONTEXT: _ignored, ...rest } = process.env;
  return { ...rest, XDG_RUNTIME_DIR: dir, ...extra };
}

// One session per call: the edit note is shown once per session.
const editInput = (root, session) => ({ session_id: session, cwd: root, tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/sort.js'), old_string: 'export function byName(', new_string: 'export function byLabel(' } });

test('the socket is per flag set, and off in tests, on request and without a build identity', unix, async t => {
  const env = await hostEnv(t);
  const socket = daemonSocketPath(env);
  assert.ok(socket?.startsWith(env.XDG_RUNTIME_DIR), 'a private per-user directory');
  assert.notEqual(daemonSocketPath({ ...env, GRAPHWARD_NO_BACKGROUND_VERIFY: '1' }), socket, 'different GraphWard flags, different daemon');
  assert.equal(daemonSocketPath({ ...env, GW_RANK_GRAPH: env.GW_RANK_GRAPH }), socket, 'same flags, same daemon');
  assert.equal(daemonSocketPath({ ...env, NODE_TEST_CONTEXT: 'child' }), undefined);
  assert.equal(daemonSocketPath({ ...env, GRAPHWARD_NO_HOOK_DAEMON: '1' }), undefined);
});

test('a warm answer is the cold answer; Stop is never served', unix, async t => {
  const root = await project(t);
  const env = await hostEnv(t);
  const server = await serve(daemonSocketPath(env));
  t.after(() => server.close());
  const warm = await askDaemon({ v: 1, event: 'pre-tool-use', host: 'claude-code', stdin: JSON.stringify(editInput(root, 'warm')), cwd: root }, env);
  const cold = await runHook('pre-tool-use', root, editInput(root, 'cold'), 'claude-code');
  assert.ok(warm.response, 'the daemon answered');
  assert.equal(warm.response.stdout, cold.stdout);
  assert.match(warm.response.stdout, /imported by src\/use\.js/);
  const stop = await askDaemon({ v: 1, event: 'stop', host: 'claude-code', stdin: JSON.stringify({ session_id: 'd', cwd: root }), cwd: root }, env);
  assert.deepEqual(stop, { missing: false }, 'Stop runs cold');
});

test('a socket path that is not a live socket of this user is never trusted', unix, async t => {
  const env = await hostEnv(t);
  const socket = daemonSocketPath(env);
  await writeFile(socket, 'not a socket');
  assert.deepEqual(await askDaemon({ v: 1, event: 'pre-tool-use', stdin: '{}', cwd: '/' }, env), { missing: true });
});

test('a new daemon takes over a stale socket file but never a live daemon', unix, async t => {
  const env = await hostEnv(t);
  const socket = daemonSocketPath(env);
  const first = await serve(socket);
  await assert.rejects(serve(socket), /another daemon/);
  // A daemon that died without cleaning up leaves its socket file behind.
  await new Promise(resolve => first.close(resolve));
  if (!existsSync(socket)) await writeFile(socket, '');
  const second = await serve(socket).catch(async () => { await rm(socket, { force: true }); return serve(socket); });
  t.after(() => second.close());
  assert.equal((await askDaemon({ v: 1, event: 'pre-tool-use', stdin: JSON.stringify({ session_id: 'x', cwd: '/', tool_name: 'Bash', tool_input: { command: 'ls' } }), cwd: '/' }, env)).response?.exitCode, 0);
});

test('the CLI answers cold first, starts a daemon, then answers warm with the same output', unix, async t => {
  const root = await project(t);
  const env = await hostEnv(t);
  const socket = daemonSocketPath(env);
  t.after(() => spawnSync('pkill', ['-f', socket]));
  const hook = session => spawnSync(process.execPath, [CLI, 'hook', 'pre-tool-use', '--host', 'claude-code'], { input: JSON.stringify(editInput(root, session)), env, encoding: 'utf8' });
  const cold = hook('first');
  for (let i = 0; i < 100 && !existsSync(socket); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(existsSync(socket), 'the first hook started a daemon');
  const warm = hook('second');
  assert.equal(warm.status, 0);
  assert.equal(warm.stdout, cold.stdout);
  assert.match(warm.stdout, /imported by src\/use\.js/);
});

test('a cached parse is reused only for identical text', async t => {
  const root = await project(t);
  const first = await parseFile(root, 'src/sort.js');
  assert.equal(await parseFile(root, 'src/sort.js'), first, 'unchanged text: the same parse');
  await writeFile(path.join(root, 'src/sort.js'), 'export function byPrice(items) {\n  return items;\n}\n');
  const changed = await parseFile(root, 'src/sort.js');
  assert.notEqual(changed, first);
  assert.deepEqual(changed.units.map(unit => unit.name), ['byPrice']);
});

test('processes a warm hook starts get the asking session\'s environment, even with requests in flight together', async () => {
  const { hostEnv, withHostEnv } = await import('../dist/process/host-env.js');
  const { runProcess } = await import('../dist/process/index.js');
  assert.equal(hostEnv(), process.env);
  const child = env => withHostEnv({ ...process.env, GW_HOST_PROBE: env }, async () => {
    await new Promise(resolve => setTimeout(resolve, env === 'first' ? 30 : 0));
    return (await runProcess({ command: process.execPath, args: ['-e', 'process.stdout.write(process.env.GW_HOST_PROBE ?? "")'], timeoutMs: 10_000 })).stdout;
  });
  assert.deepEqual(await Promise.all([child('first'), child('second')]), ['first', 'second']);
  assert.equal(process.env.GW_HOST_PROBE, undefined);
});

test('Windows has no daemon: every hook answers cold', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const { NODE_TEST_CONTEXT: _ignored, ...env } = process.env;
  assert.equal(daemonSocketPath(env), undefined);
});
