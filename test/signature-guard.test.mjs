/**
 * Callers an edit left behind (TKT-037): after an edit removes a function or changes how many
 * arguments it takes, the post-edit hook lists the call sites that no longer fit.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { signatures, callsOf, calledFunctions } from '../dist/hooks/signature-guard.js';
import { runHook } from '../dist/hooks/index.js';

test('top-level signatures: required and total parameters', () => {
  const js = signatures([
    'export function load(root: string, opts?: Options): X {}',
    'export const run = async (a: number, b = 2, ...rest: string[]) => a;',
    'function helper(this: Foo, x, { y }: Y = {}) {}',
    'export function pick<T>(items: T[], keep: (item: T) => boolean): T[] { return items.filter(keep); }',
  ].join('\n'), 'js');
  assert.deepEqual([...js.values()].map(s => [s.name, s.required, s.total, s.exported]), [
    ['load', 1, 2, true], ['run', 1, Infinity, true], ['helper', 1, 2, false], ['pick', 2, 2, true],
  ]);
  const py = signatures('def a(x, y=1, *args):\n    pass\n\ndef _b(self, z):\n    pass\n\n    def inner(q): pass\n', 'py');
  assert.deepEqual([...py.values()].map(s => [s.name, s.required, s.total, s.exported]), [['a', 1, Infinity, true], ['_b', 1, 1, false]]);
});

test('calls are counted; definitions, comments and spreads are not judged', () => {
  const source = [
    'class K {',
    '  load(a, b) {',
    '    return load(a, b, 3);',
    '  }',
    '}',
    '// load(1)',
    'const x = lib.load(1);',
    'load(...args);',
  ].join('\n');
  assert.deepEqual(callsOf(source, 'load', 'js'), [{ line: 3, args: 3 }, { line: 7, args: 1 }, { line: 8, args: undefined }]);
  assert.deepEqual(callsOf('x = a(1, y=2)\nz = mod.a(*v)\n', 'a', 'py'), [{ line: 1, args: 2 }, { line: 2, args: undefined }]);
});

test('the pre-edit note counts call sites from other files', () => {
  const graph = {
    nodes: [{ id: 's:load', kind: 'symbol', label: 'load', metadata: { sourcePath: 'src/lib.js', line: 1 } }],
    edges: [
      { from: 'a', to: 's:load', relation: 'calls', evidence: ['src/use.js:2'] },
      { from: 'b', to: 's:load', relation: 'calls', evidence: ['src/other.js:5'] },
      { from: 'c', to: 's:load', relation: 'calls', evidence: ['src/lib.js:9'] },
    ],
  };
  assert.deepEqual(calledFunctions(graph, 'src/lib.js'), [{ name: 'load', sites: 2, files: 2 }]);
});

async function project(t, files) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-callers-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), text); }
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { requireValidationOnStop: false } }));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init'); git('config', 'user.email', 't@t.co'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-m', 'base');
  return root;
}

const edited = async (root, file) => {
  const result = await runHook('post-tool-use', root, { session_id: 'callers', cwd: root, tool_name: 'Edit', tool_input: { file_path: path.join(root, file) }, tool_response: { success: true } }, 'claude-code');
  return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput.additionalContext : undefined;
};

test('an added required parameter lists the callers that pass too few arguments', async t => {
  const root = await project(t, {
    'src/lib.js': 'export function load(root) {\n  return root;\n}\n',
    'src/use.js': 'import { load } from "./lib.js";\nexport const a = load("x");\nexport const b = load("x", { fast: true });\n',
    'test/lib.test.mjs': 'import { load } from "../src/lib.js";\nload("y");\n',
    'src/unrelated.js': 'const load = (a) => a;\nload(1);\n',
  });
  await writeFile(path.join(root, 'src/lib.js'), 'export function load(root, options) {\n  return options.fast ? root : root;\n}\n');
  const note = await edited(root, 'src/lib.js');
  assert.match(note, /`load` now takes 2 argument\(s\) \(was 1\)/);
  assert.match(note, /src\/use\.js:2 \(1 argument\)/);
  assert.match(note, /test\/lib\.test\.mjs:2 \(1 argument\)/);
  assert.doesNotMatch(note, /use\.js:3/, 'a call that already passes two arguments fits');
  assert.doesNotMatch(note, /unrelated/, 'a file that does not import the module is not a caller');
  assert.equal(await edited(root, 'src/lib.js'), undefined, 'the same finding is not repeated');
  await writeFile(path.join(root, 'src/use.js'), 'import { load } from "./lib.js";\nexport const a = load("x", {});\nexport const b = load("x", { fast: true });\n');
  await writeFile(path.join(root, 'test/lib.test.mjs'), 'import { load } from "../src/lib.js";\nload("y", {});\n');
  assert.equal(await edited(root, 'src/lib.js'), undefined, 'every caller fits now');
});

test('a renamed export lists where the old name is still used', async t => {
  const root = await project(t, {
    'src/lib.ts': 'export function readRecords(root: string): string[] {\n  return [root];\n}\n',
    'src/cli.ts': 'import { readRecords } from "./lib.js";\nconsole.log(readRecords("."));\n',
  });
  await writeFile(path.join(root, 'src/lib.ts'), 'export function loadRecords(root: string): string[] {\n  return [root];\n}\n');
  assert.match(await edited(root, 'src/lib.ts'), /`readRecords` is no longer defined in src\/lib\.ts; not updated: src\/cli\.ts:2/);
});

test('Python: a dropped parameter lists callers that still pass it', async t => {
  const root = await project(t, {
    'pkg/prices.py': 'def quote(symbol, currency):\n    return symbol\n',
    'pkg/app.py': 'from pkg.prices import quote\n\nprint(quote("INFY", "INR"))\nprint(quote(symbol="TCS", currency="INR"))\n',
  });
  await writeFile(path.join(root, 'pkg/prices.py'), 'def quote(symbol):\n    return symbol\n');
  const note = await edited(root, 'pkg/prices.py');
  assert.match(note, /`quote` now takes 1 argument\(s\) \(was 2\)/);
  assert.match(note, /pkg\/app\.py:3 \(2 arguments\), pkg\/app\.py:4 \(2 arguments\)/);
});
