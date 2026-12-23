/**
 * Call edges from a SCIP index (TKT-037). The index here is encoded by hand in SCIP's protobuf
 * format, as scip-python and scip-java write it, so the test needs no indexer installed.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildGraph } from '../dist/graph/index.js';
import { decodeScipIndex, scipSymbolName } from '../dist/graph/parsers/scip-index.js';

const varint = (n) => { const out = []; while (n > 127) { out.push((n % 128) | 128); n = Math.floor(n / 128); } out.push(n); return out; };
const field = (num, wire, payload) => [...varint(num * 8 + wire), ...payload];
const message = (num, data) => field(num, 2, [...varint(data.length), ...data]);
const str = (num, text) => message(num, [...Buffer.from(text)]);
const packed = (num, ints) => message(num, ints.flatMap(varint));
const occurrence = ({ range, symbol, roles = 0, enclosing }) => [...packed(1, range), ...str(2, symbol), ...(roles ? field(3, 0, varint(roles)) : []), ...(enclosing ? packed(7, enclosing) : [])];
const document = (file, language, occurrences) => [...str(1, file), ...occurrences.flatMap(item => message(2, occurrence(item))), ...str(4, language)];
const index = (tool, documents) => Buffer.from([...message(1, message(2, str(1, tool))), ...documents.flatMap(doc => message(2, document(...doc)))]);

const PY = 'scip-python python app 0.1 ';
const pythonIndex = index('scip-python', [
  ['src/billing.py', 'python', [
    { range: [1, 8, 13], symbol: `${PY}\`billing\`/Invoice#total().`, roles: 1 },
    { range: [5, 4, 11], symbol: `${PY}\`billing\`/compute().`, roles: 1 },
    { range: [6, 19, 24], symbol: `${PY}\`billing\`/Invoice#total().` },
  ]],
  ['src/report.py', 'python', [
    { range: [0, 20, 27], symbol: `${PY}\`billing\`/compute().`, roles: 2 },
    { range: [3, 4, 10], symbol: `${PY}\`report\`/render().`, roles: 1 },
    { range: [5, 15, 22], symbol: `${PY}\`billing\`/compute().` },
  ]],
]);
const javaIndex = index('scip-java', [
  ['src/App.java', 'java', [
    { range: [1, 13, 19], symbol: 'semanticdb maven . . App#helper().', roles: 1, enclosing: [1, 2, 3, 3] },
    { range: [4, 21, 25], symbol: 'semanticdb maven . . App#main().', roles: 1, enclosing: [4, 2, 6, 3] },
    { range: [5, 23, 29], symbol: 'semanticdb maven . . App#helper().' },
  ]],
]);

async function project(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-scip-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, '.graphward/scip'), { recursive: true });
  await writeFile(path.join(root, 'src/billing.py'), 'class Invoice:\n    def total(self, lines):\n        return sum(line.amount for line in lines)\n\n\ndef compute(invoice, lines):\n    return invoice.total(lines)\n');
  await writeFile(path.join(root, 'src/report.py'), 'from billing import compute, Invoice\n\n\ndef render(lines):\n    invoice = Invoice()\n    return str(compute(invoice, lines))\n');
  await writeFile(path.join(root, 'src/App.java'), 'class App {\n  static int helper(int x) {\n    return x + 1;\n  }\n  public static void main(String[] args) {\n    System.out.println(helper(2));\n  }\n}\n');
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' } }));
  // Indexes written after the sources, as an indexer run would.
  const later = new Date(Date.now() + 5000);
  await writeFile(path.join(root, 'index.scip'), pythonIndex);
  await writeFile(path.join(root, '.graphward/scip/java.scip'), javaIndex);
  await utimes(path.join(root, 'index.scip'), later, later);
  await utimes(path.join(root, '.graphward/scip/java.scip'), later, later);
  return root;
}

const graphOf = async (root) => JSON.parse(await readFile(path.join(root, '.graphward/graph/dependency-graph.json'), 'utf8'));
const edge = (graph, from, to) => graph.edges.find(item => item.relation === 'calls' && item.from === from && item.to === to);

test('SCIP symbol names match the native graph\'s names', () => {
  assert.deepEqual(scipSymbolName(`${PY}\`billing\`/Invoice#total().`), { name: 'Invoice.total', callable: true });
  assert.deepEqual(scipSymbolName('scip-typescript npm my  pkg 1.0.0 src/`billing.ts`/compute().'), { name: 'compute', callable: true });
  assert.deepEqual(scipSymbolName('semanticdb maven . . com/example/App#helper(+1).'), { name: 'App.helper', callable: true });
  assert.deepEqual(scipSymbolName('rust-analyzer cargo app 0.1.0 store/Store#[T]get().(key)'), { name: 'Store.get', callable: true });
  assert.deepEqual(scipSymbolName(`${PY}\`billing\`/Invoice#`), { name: 'Invoice', callable: false });
  assert.equal(scipSymbolName('local 4'), undefined);
});

test('the decoder reads documents, ranges, roles and enclosing ranges', () => {
  const decoded = decodeScipIndex(javaIndex);
  assert.equal(decoded.tool, 'scip-java');
  assert.equal(decoded.documents[0].path, 'src/App.java');
  assert.deepEqual(decoded.documents[0].occurrences[1], { range: [4, 21, 25], symbol: 'semanticdb maven . . App#main().', roles: 1, enclosing: [4, 2, 6, 3] });
});

test('a graph build adds the SCIP call edges, and symbols for languages the native graph does not parse', async t => {
  const root = await project(t);
  const result = await buildGraph(root, { write: true, providerEvidence: false });
  const graph = await graphOf(root);
  const render = edge(graph, 'symbol:src/report#render', 'symbol:src/billing#compute');
  assert.ok(render, 'cross-file call resolved by the indexer');
  assert.deepEqual(render.evidence, ['src/report.py:6'], 'the import line is not a call');
  assert.equal(render.metadata.scip, 'scip-python');
  const method = edge(graph, 'symbol:src/billing#compute', 'symbol:src/billing#Invoice.total');
  assert.ok(method?.evidence.includes('src/billing.py:7'), 'a method call through an instance');
  const java = edge(graph, 'symbol:src/App#App.main', 'symbol:src/App#App.helper');
  assert.ok(java, 'Java call edge from the enclosing range');
  assert.equal(graph.nodes.find(node => node.id === 'symbol:src/App#App.helper')?.metadata.extraction, 'scip');
  assert.equal(result.scip.indexes.length, 2);

  // Idempotent: a second build adds nothing twice.
  await buildGraph(root, { write: true, providerEvidence: false });
  const again = await graphOf(root);
  assert.equal(again.edges.filter(item => item.from === 'symbol:src/report#render' && item.to === 'symbol:src/billing#compute').length, 1);
});

test('documents edited after the index was written are skipped; graph.scip "off" reads nothing', async t => {
  const root = await project(t);
  const newer = new Date(Date.now() + 60_000);
  await writeFile(path.join(root, 'src/report.py'), '\n\nfrom billing import compute, Invoice\n\n\ndef render(lines):\n    return str(compute(Invoice(), lines))\n');
  await utimes(path.join(root, 'src/report.py'), newer, newer);
  const result = await buildGraph(root, { write: true, providerEvidence: false });
  assert.equal(result.scip.documentsSkipped, 1);
  assert.equal(edge(await graphOf(root), 'symbol:src/report#render', 'symbol:src/billing#compute')?.metadata.scip, undefined, 'no SCIP evidence from a stale document');

  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, graph: { scip: 'off' } }));
  const off = await buildGraph(root, { write: true, providerEvidence: false });
  assert.equal(off.scip, undefined);
  assert.equal(edge(await graphOf(root), 'symbol:src/App#App.main', 'symbol:src/App#App.helper'), undefined);
});

/** A stand-in scip-python on PATH: writes the Python index to --output and counts its runs. */
async function fakeIndexer(t, root, { fail = false } = {}) {
  const bin = path.join(root, '.bin');
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, 'index.bin'), pythonIndex);
  const script = path.join(bin, 'scip-python');
  await writeFile(script, `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
fs.appendFileSync(${JSON.stringify(path.join(bin, 'runs'))}, 'x');
if (${fail}) { console.error('scip-python: no python environment'); process.exit(2); }
const out = process.argv[process.argv.indexOf('--output') + 1];
fs.copyFileSync(${JSON.stringify(path.join(bin, 'index.bin'))}, out);
`, { mode: 0o755 });
  if (process.platform === 'win32') await writeFile(`${script}.cmd`, '@node "%~dp0scip-python" %*\r\n'); // as npm installs it
  const before = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  t.after(() => { process.env.PATH = before; });
  return { runs: async () => (await readFile(path.join(bin, 'runs'), 'utf8').catch(() => '')).length };
}

async function pythonOnly(t) {
  const root = await project(t);
  await rm(path.join(root, 'index.scip'));
  await rm(path.join(root, '.graphward/scip'), { recursive: true });
  await rm(path.join(root, 'src/App.java'));
  return root;
}

test('explicit builds run an installed SCIP indexer once its sources change, and read what it wrote', async t => {
  const root = await pythonOnly(t);
  const indexer = await fakeIndexer(t, root);
  // Hook-style builds never run indexers.
  const plain = await buildGraph(root, { write: true, providerEvidence: false });
  assert.equal(plain.scipIndexers, undefined);
  assert.equal(await indexer.runs(), 0);

  const result = await buildGraph(root, { write: true, providerEvidence: false, scipIndexers: true });
  assert.equal(await indexer.runs(), 1);
  assert.equal(result.scipIndexers.find(run => run.tool === 'scip-python')?.ok, true);
  assert.equal(result.scipIndexers.find(run => run.tool === 'scip-java'), undefined, 'no Java files, no Java indexer');
  assert.ok(edge(await graphOf(root), 'symbol:src/report#render', 'symbol:src/billing#compute')?.metadata.scip, 'the new index was read in the same build');

  // Nothing changed: the index is current and the indexer does not run again.
  const again = await buildGraph(root, { write: true, providerEvidence: false, scipIndexers: true });
  assert.equal(again.scipIndexers.find(run => run.tool === 'scip-python')?.skipped, 'current');
  assert.equal(await indexer.runs(), 1);

  // A source edit makes it stale.
  const later = new Date(Date.now() + 60_000);
  await utimes(path.join(root, 'src/report.py'), later, later);
  await buildGraph(root, { write: true, providerEvidence: false, scipIndexers: true });
  assert.equal(await indexer.runs(), 2);

  // graph.scip "read" uses indexes already written but never runs an indexer.
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, graph: { scip: 'read' } }));
  await utimes(path.join(root, 'src/report.py'), new Date(Date.now() + 120_000), new Date(Date.now() + 120_000));
  const read = await buildGraph(root, { write: true, providerEvidence: false, scipIndexers: true });
  assert.equal(read.scipIndexers, undefined);
  assert.equal(await indexer.runs(), 2);
});

test('a failing SCIP indexer leaves the graph built without it', async t => {
  const root = await pythonOnly(t);
  await fakeIndexer(t, root, { fail: true });
  const result = await buildGraph(root, { write: true, providerEvidence: false, scipIndexers: true });
  const run = result.scipIndexers.find(item => item.tool === 'scip-python');
  assert.equal(run.ok, false);
  assert.match(run.detail, /exit 2: scip-python: no python environment/);
  assert.ok(result.nodeCount > 0);
  assert.equal(result.scip, undefined, 'no index was written');
});
