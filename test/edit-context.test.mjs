/** Pre-edit context: importers and covering tests, once per file per session, never a block. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runHook } from '../dist/hooks/index.js';
import { editNeighbourhood } from '../dist/hooks/edit-context.js';

const graph = {
  nodes: [
    { id: 'module:src/a', kind: 'module', path: 'src/a.ts' },
    { id: 'module:src/b', kind: 'module', path: 'src/b.ts' },
    { id: 'module:src/c', kind: 'module', path: 'src/c.ts' },
    { id: 'module:test/a.test', kind: 'module', path: 'test/a.test.mjs' },
  ],
  edges: [
    { from: 'module:src/b', to: 'module:src/a', relation: 'imports', evidence: [], metadata: {} },
    { from: 'module:src/c', to: 'module:src/a', relation: 'imports-type', evidence: [], metadata: {} },
    { from: 'module:test/a.test', to: 'module:src/b', relation: 'imports', evidence: [], metadata: {} },
  ],
};

test('neighbourhood lists runtime importers only and leaves tests to the selector', () => {
  const result = editNeighbourhood(graph, 'src/a.ts', () => ['test/a.test.mjs']);
  assert.deepEqual(result, { importers: ['src/b.ts'], tests: ['test/a.test.mjs'] });
});

async function project(t, hooks) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-editctx-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, '.graphward/graph'), { recursive: true });
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src/a.ts'), 'export const a = 1;\n');
  await writeFile(path.join(root, '.graphward/graph/dependency-graph.json'), JSON.stringify(graph));
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, ...(hooks ? { hooks } : {}) }));
  return root;
}
const edit = async (root, session = 's1') => (await runHook('pre-tool-use', root, { session_id: session, cwd: root, tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/a.ts'), old_string: '1', new_string: '2' } }, 'claude-code')).stdout ?? '';

test('the first edit of a file in a session carries its importers and tests; repeats are silent', async t => {
  const root = await project(t);
  const first = await edit(root);
  assert.match(first, /additionalContext/);
  assert.match(first, /imported by src\/b\.ts/);
  assert.match(first, /test\/a\.test\.mjs/);
  assert.doesNotMatch(first, /deny/);
  assert.equal(await edit(root), '');
  assert.match(await edit(root, 's2'), /src\/b\.ts/, 'a new session hears it again');
});

test('editContext off and a missing graph both stay silent', async t => {
  assert.equal(await edit(await project(t, { editContext: 'off' })), '');
  const root = await project(t);
  await rm(path.join(root, '.graphward/graph/dependency-graph.json'));
  assert.equal(await edit(root), '');
});
