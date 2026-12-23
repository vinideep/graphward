/** Warm CCE worker protocol: a reply is used, anything else falls back (undefined). */
import assert from 'node:assert/strict';
import test from 'node:test';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { queryWorker, workerSocket } from '../dist/providers/cce-worker.js';

async function server(t, reply) {
  const dir = await mkdtemp(path.join(tmpdir(), 'gw-w-'));
  const socket = path.join(dir, 's.sock');
  const srv = net.createServer(connection => connection.once('data', data => reply(connection, JSON.parse(String(data)))));
  await new Promise(resolve => srv.listen(socket, resolve));
  t.after(async () => { srv.close(); await rm(dir, { recursive: true, force: true }); });
  return socket;
}

test('a worker reply becomes hits; the request carries the query and top_k', { skip: process.platform === 'win32' && 'the worker uses a Unix socket' }, async t => {
  let seen;
  const socket = await server(t, (c, request) => { seen = request; c.end(JSON.stringify({ hits: [{ path: 'workspace/src/a.ts', startLine: 3, endLine: 9, score: null }] }) + '\n'); });
  assert.deepEqual(await queryWorker(socket, 'find a', 40, 2000), [{ path: 'workspace/src/a.ts', startLine: 3, endLine: 9, score: null }]);
  assert.deepEqual(seen, { query: 'find a', top_k: 40 });
});

test('no worker, an error reply, garbage or a slow worker all fall back', { skip: process.platform === 'win32' && 'the worker uses a Unix socket' }, async t => {
  assert.equal(await queryWorker(path.join(tmpdir(), 'gw-none.sock'), 'q', 5, 500), undefined);
  assert.equal(await queryWorker(await server(t, c => c.end('{"error":"boom"}\n')), 'q', 5, 1000), undefined);
  assert.equal(await queryWorker(await server(t, c => c.end('not json\n')), 'q', 5, 1000), undefined);
  assert.equal(await queryWorker(await server(t, () => {}), 'q', 5, 200), undefined);
});

test('the socket is per index identity and stays short enough for unix sockets', () => {
  assert.notEqual(workerSocket('a'), workerSocket('b'));
  assert.equal(workerSocket('a'), workerSocket('a'));
  assert.ok(workerSocket('x'.repeat(500)).length < 104);
});
