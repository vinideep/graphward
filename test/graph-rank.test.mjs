/**
 * Personalised PageRank over the file graph (TKT-037): files connected to the seeds outrank files
 * that are not, and calls weigh more than imports.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { personalisedRank, fileGraph } from '../dist/context/graph-rank.js';

const mod = (file) => ({ id: `module:${file}`, kind: 'module', path: file });
const sym = (file, name) => ({ id: `symbol:${file}#${name}`, kind: 'symbol', label: name, metadata: { sourcePath: file } });
const graph = {
  nodes: [mod('src/a.ts'), mod('src/b.ts'), mod('src/c.ts'), mod('src/d.ts'), mod('test/a.test.ts'), sym('src/a.ts', 'run'), sym('src/b.ts', 'helper')],
  edges: [
    { from: 'symbol:src/a.ts#run', to: 'symbol:src/b.ts#helper', relation: 'calls' },
    { from: 'module:src/a.ts', to: 'module:src/c.ts', relation: 'imports' },
    { from: 'module:test/a.test.ts', to: 'module:src/a.ts', relation: 'imports' },
  ],
};

test('neighbours of the seeds rank above unconnected files; calls weigh more than imports', () => {
  const rank = personalisedRank(graph, new Map([['src/a.ts', 1]]), { isExcluded: file => file.startsWith('test/') });
  assert.ok(rank.get('src/a.ts') > rank.get('src/b.ts'), 'the seed keeps most of the mass');
  assert.ok(rank.get('src/b.ts') > rank.get('src/c.ts'), 'a called file outranks an imported one');
  assert.equal(rank.get('src/d.ts') ?? 0, 0, 'an unconnected file gets nothing');
  assert.equal(rank.get('test/a.test.ts') ?? 0, 0, 'excluded files get nothing');
  assert.ok(fileGraph(graph).get('src/b.ts').has('src/a.ts'), 'edges are followed both ways');
});

test('no seeds, no ranking', () => {
  assert.equal(personalisedRank(graph, new Map()).size, 0);
});
