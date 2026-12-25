import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { buildGraph, ensureFreshGraph, findSymbol, whoCalls } from '../dist/graph/index.js';
import { findDefinitions } from '../dist/graph/parsers/js-definitions.js';

const names = (file, code) => findDefinitions(ts, file, code).map(item => item.name);

async function project(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gw-unit-js-definitions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  return root;
}

test('every way to write a function is found', () => {
  const forms = {
    'n => n * 2': 'const f = n => n * 2;',
    'parameters with a call': 'const f = (a = g(1)) => { return a; };',
    'returns an object': 'const f = ({ a, b }) => ({ a, b });',
    'returns a function': 'const f = a => b => a + b;',
    'async': 'export const f = async id => id;',
    'function expression': 'const f = function (x) { return x; };',
    'typed variable': 'const f: (n: number) => number = n => n;',
    'generic': 'const f = <T,>(n: T): T => n;',
    'type assertion': 'const f = ((n) => n) as Fn;',
    'CommonJS': 'exports.f = n => n;',
    'module.exports.f': 'module.exports.f = function () {};',
    'module.exports = function f': 'module.exports = function f() {};',
  };
  for (const [form, code] of Object.entries(forms)) assert.deepEqual(names('a.ts', code), ['f'], form);
  assert.deepEqual(names('a.jsx', 'export const Row = React.memo(({ a }) => <b>{a}</b>);'), ['Row']);
  assert.deepEqual(names('a.ts', 'class K { save = () => 1; static of = n => n; load() {} constructor() {} }'), ['K', 'K.save', 'K.of', 'K.load', 'K.constructor']);
});

test('text that only looks like a function is not one', () => {
  assert.deepEqual(names('a.js', 'const limit = 42;\nconst list = items.map(n => n);\nconst text = `\nfunction inside() {}\n`;\n// const old = n => n;\n'), []);
});

test('it knows which functions other files can reach', () => {
  const found = findDefinitions(ts, 'a.js', 'const a = n => n;\nconst b = n => n;\nexport const c = () => { const d = n => n; return d; };\nexport { a as renamed };\n');
  assert.deepEqual(Object.fromEntries(found.map(item => [item.name, [item.exported, item.fileLocal]])), { a: [true, false], b: [false, true], c: [true, false], d: [false, true] });
  // Without imports or exports a file is a script, and its functions are global.
  assert.equal(findDefinitions(ts, 'a.js', 'const a = n => n;')[0].fileLocal, false);
  assert.equal(findDefinitions(ts, 'a.js', 'const a = n => n;\nmodule.exports = { a };')[0].exported, true);
});

test('find_symbol and who_calls answer for a short arrow function', async t => {
  const root = await project(t, {
    'src/price.js': 'export const price = n => n * 2;\n',
    'src/total.js': 'import { price } from "./price.js";\nexport const total = n => price(n) + 1;\n',
    'src/Row.jsx': 'import { price } from "./price.js";\nexport const Row = ({ n }) => <b>{price(n)}</b>;\n',
  });
  await buildGraph(root);
  const [match, ...rest] = await findSymbol(root, 'price');
  assert.equal(rest.length, 0);
  assert.equal(match.path, 'src/price.js');
  assert.deepEqual(match.evidence, ['src/price.js:1']);
  assert.deepEqual((await whoCalls(root, 'price')).callers.map(item => item.label).sort(), ['Row', 'total']);
});

test('a call is not linked to a helper that another file keeps to itself', async t => {
  const root = await project(t, {
    'src/a.js': 'import { writeFile } from "node:fs/promises";\nexport function save() { return writeFile("x", "y"); }\n',
    'src/b.js': 'const writeFile = (a, b) => [a, b];\nexport const other = () => writeFile(1, 2);\n',
  });
  await buildGraph(root);
  assert.deepEqual((await whoCalls(root, 'writeFile')).callers.map(item => item.label), ['other']);
});

test('the graph of an older version is rebuilt once, though no file changed', async t => {
  const root = await project(t, { 'src/price.js': 'export const price = n => n * 2;\n' });
  await buildGraph(root);
  const file = path.join(root, '.graphward/graph/dependency-graph.json');
  const graph = JSON.parse(await readFile(file, 'utf8'));
  graph.builder = 2;
  graph.nodes = graph.nodes.filter(node => node.kind !== 'symbol');
  graph.edges = graph.edges.filter(edge => edge.relation !== 'defines');
  await writeFile(file, JSON.stringify(graph));
  assert.equal((await ensureFreshGraph(root, { deferFull: true })).deferredFull, true, 'a hook leaves it to the background');
  assert.equal((await ensureFreshGraph(root)).mode, 'full');
  assert.equal((await findSymbol(root, 'price')).length, 1);
  assert.equal((await ensureFreshGraph(root)).refreshed, false);
});

test('a private helper of the same name does not hide the real definition', async t => {
  const root = await project(t, {
    'src/a.js': 'export function run() {\n  const openOrder = () => 0;\n  return openOrder();\n}\n',
    'src/z.js': 'export const openOrder = id => id;\n',
  });
  await buildGraph(root);
  assert.deepEqual((await findSymbol(root, 'openOrder')).map(item => item.path), ['src/z.js', 'src/a.js']);
});
