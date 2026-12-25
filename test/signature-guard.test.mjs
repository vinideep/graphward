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
import { calledFunctions, staleCalls } from '../dist/hooks/signature-guard.js';
import { findCalls, parseJs, readModule } from '../dist/hooks/callers-js.js';
import { pythonCalls, pythonCode, pythonFunctions } from '../dist/hooks/callers-py.js';
import { buildGraph } from '../dist/graph/index.js';
import { loadGraph } from '../dist/hooks/edit-context.js';
import { runHook } from '../dist/hooks/index.js';

test('top-level signatures: required and total parameters', () => {
  const js = readModule(parseJs([
    'export function load(root: string, opts?: Options): X {}',
    'export const run = async (a: number, b = 2, ...rest: string[]) => a;',
    'function helper(this: Foo, x, { y }: Y = {}) {}',
    'export function pick<T>(items: T[], keep: (item: T) => boolean): T[] { return items.filter(keep); }',
  ].join('\n'), 'a.ts')).functions;
  assert.deepEqual([...js.values()].map(s => [s.name, s.required, s.total, s.exported]), [
    ['load', 1, 2, true], ['run', 1, Infinity, true], ['helper', 1, 2, false], ['pick', 2, 2, true],
  ]);
  const py = pythonFunctions('def a(x, y=1, *args):\n    pass\n\ndef _b(self, z):\n    pass\n\n    def inner(q): pass\n');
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
  const wanted = specifier => specifier === './lib' ? { names: new Map([['load', 'id']]), commonJs: false } : undefined;
  assert.deepEqual(findCalls(parseJs(`import { load } from './lib'; import * as lib from './lib';\n${source}`, 'a.ts'), wanted).calls.get('id'), [{ line: 4, args: 3 }, { line: 8, args: 1 }, { line: 9, args: undefined }]);
  assert.deepEqual(pythonCalls(pythonCode('x = a(1, y=2)  # a(1)\nz = mod.a(*v)\nw = "a(3)"\n'), ['a'], ['mod'], 'a'), [
    { line: 1, positional: 1, keywords: ['y'], open: false }, { line: 2, positional: 1, keywords: [], open: true }]);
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

/** The sites listed after `edits` to a committed project; the first edited file is the one judged. */
async function listed(t, files, edits) {
  const root = await project(t, files);
  for (const [file, text] of Object.entries(edits)) { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), text); }
  await buildGraph(root, { write: true });
  return (await staleCalls(root, Object.keys(edits)[0], await loadGraph(root), 20_000)).flatMap(finding => finding.sites);
}

test('a function that is still there in another form is not called gone', async t => {
  const use = { 'src/use.tsx': 'import { price } from "./price";\nprice(1);\n' };
  const before = 'export const price = (a: number) => a;\n';
  const forms = {
    'arrow without brackets': 'export const price = a => a;', 'function expression': 'export const price = function (a: number) { return a; };', 'wrapped': 'export const price = cache((a: number, b: number) => a);',
    'default with a call': 'export const price = (a: number, now = Date.now()) => a + now;', 'typed': 'export const price: (a: number) => number = a => a;', 'bounded generic': 'export function price<T extends (x: number) => void>(a: T) { return a; }',
    'class': 'export class price {}', 'overloads': 'export function price(a: number): number;\nexport function price(a: string, b: string): number;\nexport function price(a: any) { return a; }',
    'nested namesake': 'export const price = (a: number) => a;\nexport function list(xs: number[]) {\n  const price = (x: number, y: number) => x;\n  return xs.map(x => price(x, 1));\n}', 'alias': 'export function cost(a: number) { return a; }\nexport const price = cost;',
    'renamed export': 'export function cost(a: number) { return a; }\nexport { cost as price };', 'reads arguments': 'export function price() { return arguments[0]; }', 'conditional': 'let price;\nif (x) { price = (a: number) => a; }\nexport { price };',
  };
  for (const [form, text] of Object.entries(forms)) assert.deepEqual(await listed(t, { 'src/price.ts': before, ...use }, { 'src/price.ts': text + '\n' }), [], form);
  const money = { 'src/money.ts': 'export function price(a: number) { return a; }\n' };
  for (const text of ['export { price } from "./money";', 'export * from "./money";', 'import { price } from "./money";\nexport { price };', 'export * from "some-package";'])
    assert.deepEqual(await listed(t, { 'src/price.ts': before, ...use }, { 'src/price.ts': text + '\n', ...money }), [], text);
  // Moved with a new parameter, or really gone.
  assert.deepEqual(await listed(t, { 'src/price.ts': before, ...use }, { 'src/price.ts': 'export { price } from "./money";\n', 'src/money.ts': 'export function price(a: number, b: number) { return a; }\n' }), ['src/use.tsx:2 (1 argument)']);
  assert.deepEqual(await listed(t, { 'src/price.ts': before, ...use, 'src/type.ts': 'import type { price } from "./price";\nexport type P = typeof price;\n' }, { 'src/price.ts': 'const price = (a: number) => a;\nexport const other = price;\n' }), ['src/use.tsx:2', 'src/type.ts:1 (imported)']);
});

test('a removed function that is still provided some other way is not called gone', async t => {
  const before = 'function fmt(x) { return x; }\nexport function main() { return fmt(1); }\n', after = 'export function main() { return fmt(1); }\n';
  const left = (extra, text = after) => listed(t, { 'src/a.ts': before, ...extra }, { 'src/a.ts': text });
  assert.deepEqual(await left({}), ['src/a.ts:1']);
  assert.deepEqual(await left({ 'package.json': '{"dependencies":{"nuxt":"4"}}', 'server/utils/fmt.ts': 'export const fmt = (x: number) => x;\n' }), []);
  assert.deepEqual(await left({ 'package.json': '{"devDependencies":{"unplugin-auto-import":"20"}}' }), []);
  assert.deepEqual(await left({ 'types/globals.d.ts': 'declare function fmt(x: number): number;\n' }), []);
  assert.deepEqual(await left({}, `/* global fmt */\n${after}`), []);
  assert.deepEqual(await left({}, `globalThis.fmt = x => x;\n${after}`), []);
  // Node's own `events`, though `baseUrl` leads to a file of that name.
  const once = parameters => `export function once(${parameters}) { return a; }\n`;
  assert.deepEqual(await listed(t, { 'tsconfig.json': '{"compilerOptions":{"baseUrl":"src"}}', 'src/events.ts': once('a'), 'src/b.ts': 'import { once } from "events";\nonce(1);\n', 'src/c.ts': 'import { once } from "./events";\nonce(1);\n' }, { 'src/events.ts': once('a, b') }), ['src/c.ts:2 (1 argument)']);
});

test('calls are counted as the language reads them', async t => {
  const edit = { 'src/check.ts': 'export function check(ok: unknown, message: unknown) { return [ok, message]; }\n' };
  const calls = async (lines, before = 'export function check(ok: unknown) { return ok; }\n') => listed(t, { 'src/check.ts': before, 'src/use.tsx': `import { check } from "./check";\n${lines.join('\n')}\n` }, edit);
  assert.deepEqual(await calls([
    'check(count < limit, "too many");', 'check(a << 3, "x");', 'check(a < b, c > d);', 'check(<b>Name</b>, <i>Value</i>);', "check(<p>Don't, do that</p>, 'x');", 'check(a! / b, c! / d);', 'check(i++ / 2, b / 3);',
    'check(/a,b/, `x ${check(1, 2)}, y`);', 'check(', '  first, // one, two', '  second,', ');', 'check(...both);', '// @ts-expect-error', 'check(1);',
    'interface S {', '  check(a: number): boolean;', '}', 'class A { #check(a: number) {} go() { this.#check(1); } check(a: number): (b: string) => void { return () => {}; } }',
    'export function f(check: (n: number) => void) { check(1); }', 'function g() { const check = (n: number) => n; return check(1); }', 'other.check(1);',
  ]), []);
  assert.deepEqual(await calls(['check(<b>Hello, world</b>);', 'if (x) { check(a < b); }', '{ const check = 1; }', 'check?.(1);', 'check!(1);']), ['src/use.tsx:2 (1 argument)', 'src/use.tsx:3 (1 argument)', 'src/use.tsx:5 (1 argument)', 'src/use.tsx:6 (1 argument)']);
  // It passed too few arguments before the edit too: not left behind by it.
  assert.deepEqual(await calls(['check();'], 'export function check(ok: unknown) { return ok; }\n'), []);
});

test('imports lead to the edited module and to no other', async t => {
  const app = name => ({ [`apps/${name}/tsconfig.json`]: '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["./src/*"]}}}', [`apps/${name}/package.json`]: `{"name":"${name}"}`,
    [`apps/${name}/src/lib/utils.ts`]: 'export function format(d: Date) { return d; }\n', [`apps/${name}/src/page.tsx`]: 'import { format } from "@/lib/utils";\nformat(new Date());\n' });
  assert.deepEqual(await listed(t, { ...app('web'), ...app('admin') }, { 'apps/web/src/lib/utils.ts': 'export function format(d: Date, locale: string) { return d; }\n' }), ['apps/web/src/page.tsx:2 (1 argument)']);
  const utils = { 'src/utils.ts': 'export function cell(a) { return a; }\n', 'src/table/utils.ts': 'export function cell(a) { return a; }\n', 'src/page.ts': 'import { cell } from "@/utils";\ncell(1);\n' };
  for (const config of [{ 'tsconfig.json': '{ // aliases\n "extends": "./tsconfig.base", }', 'tsconfig.base.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}' }, { 'package.json': '{}' }]) {
    assert.deepEqual(await listed(t, { ...utils, ...config }, { 'src/table/utils.ts': 'export function cell(a, b) { return a; }\n' }), [], 'a deeper file of the same name');
    assert.deepEqual(await listed(t, { ...utils, ...config }, { 'src/utils.ts': 'export function cell(a, b) { return a; }\n' }), ['src/page.ts:2 (1 argument)']);
  }
  assert.deepEqual(await listed(t, { 'packages/u/package.json': '{"name":"@acme/u"}', 'packages/u/src/index.ts': 'export { run } from "./run";\n', 'packages/u/src/run.ts': 'export const run = (a) => a;\n', 'apps/web/use.ts': 'import { run } from "@acme/u";\nimport { run as other } from "@acme/v";\nrun(1);\nother(1);\n' },
    { 'packages/u/src/run.ts': 'export const run = (a, b) => a;\n' }), ['apps/web/use.ts:3 (1 argument)']);
  // A barrel passes on what it names, under the name it gives.
  const shop = { 'src/money.js': 'export function format(a) { return a; }\nexport function parse(a) { return a; }\n', 'src/date.js': 'export function format(d) { return d; }\n' };
  const use = names => `import { ${names.join(', ')} } from "../src/index.js";\n${names.map(name => `${name}(1);`).join('\n')}\n`;
  const both = 'export function format(a, cur) { return a; }\nexport function parse(a, cur) { return a; }\n';
  assert.deepEqual(await listed(t, { ...shop, 'src/index.js': 'export { parse as read } from "./money.js";\nexport { format } from "./date.js";\n', 'app/use.js': use(['format', 'read']) }, { 'src/money.js': both }), ['app/use.js:3 (1 argument)']);
  assert.deepEqual(await listed(t, { ...shop, 'src/index.js': 'export * from "./money.js";\nexport { format } from "./date.js";\n', 'app/use.js': use(['format', 'parse']) }, { 'src/money.js': both }), ['app/use.js:3 (1 argument)']);
  assert.deepEqual(await listed(t, { 'src/price.js': 'export function price(a) { return a; }\n', 'src/index.js': 'export * from "./price.js";\nexport * from "./money.js";\n', 'src/money.js': 'export const x = 1;\n', 'app/use.js': use(['price']) },
    { 'src/price.js': 'export const y = 1;\n', 'src/money.js': 'export function price(a) { return a; }\n' }), [], 'moved behind the barrel');
  // CommonJS, defaults and names outside ASCII.
  assert.deepEqual(await listed(t, { 'src/price.js': 'function price(a) { return a; }\nfunction tax(a) { return a; }\nmodule.exports = { price, total: tax };\n', 'src/größe.js': 'const { price, total: sum } = require("./price");\nconst all = require("./price");\nprice(1);\nsum(1);\nall.total(1);\nrequire("./price").price(1);\n' },
    { 'src/price.js': 'function price(a, b) { return a; }\nfunction tax(a, b) { return a; }\nmodule.exports = { price, total: tax };\n' }), ['src/größe.js:3 (1 argument)', 'src/größe.js:6 (1 argument)', 'src/größe.js:4 (1 argument)', 'src/größe.js:5 (1 argument)']);
  assert.deepEqual(await listed(t, { 'src/price.js': 'export default function (a) { return a; }\n', 'src/use.js': 'import cost from "./price.js";\ncost(1);\n' }, { 'src/price.js': 'export default function (a, b) { return a; }\n' }), ['src/use.js:2 (1 argument)']);
});

test('imports without a leading dot: baseUrl, exact aliases, workspace packages, $lib', async t => {
  const date = 'export function day(d) { return d; }\n', longer = 'export function day(d, locale) { return d; }\n';
  const use = specifier => `import { day } from "${specifier}";\nday(1);\n`, site = file => [`${file}:2 (1 argument)`];
  const cases = [
    ['src/users/date.ts', { 'tsconfig.json': '{"compilerOptions":{"baseUrl":"./"}}', 'src/orders/a.ts': use('src/users/date') }, 'src/orders/a.ts'],
    ['components/date.js', { 'jsconfig.json': '{"compilerOptions":{"baseUrl":"."}}', 'pages/a.js': use('components/date') }, 'pages/a.js'],
    ['src/utils/index.ts', { 'tsconfig.json': '{"extends":"./base.json","compilerOptions":{"paths":{"@/*":["./*"]}}}', 'base.json': '{"compilerOptions":{"baseUrl":"src"}}', 'src/x/a.ts': use('utils') }, 'src/x/a.ts'],
    ['libs/ui/src/index.ts', { 'tsconfig.base.json': '{"compilerOptions":{"paths":{"@acme/ui":["libs/ui/src/index.ts"]}}}', 'apps/web/p.ts': use('@acme/ui-core'), 'apps/web/r.ts': use('@acme/ui') }, 'apps/web/r.ts'],
    ['packages/utils/src/date.ts', { 'packages/utils/package.json': '{"name":"@repo/utils","exports":{"./*":"./src/*.ts"}}', 'apps/web/a.ts': use('@repo/utils/date') }, 'apps/web/a.ts'],
    ['packages/utils/src/date.ts', { 'packages/utils/package.json': '{"name":"@repo/utils","exports":{"./date":{"types":"./dist/date.d.ts","default":"./dist/date.js"}}}', 'apps/web/a.ts': use('@repo/utils/date') }, 'apps/web/a.ts'],
    ['src/lib/date.js', { 'package.json': '{}', 'src/routes/a.js': use('$lib/date') }, 'src/routes/a.js'],
  ];
  for (const [file, files, caller] of cases) assert.deepEqual(await listed(t, { [file]: date, ...files }, { [file]: longer }), site(caller), caller + Object.keys(files)[0]);
});

test('a file that is half edited says nothing about the functions below the gap', async t => {
  const tax = 'export function tax(a) {\n  return a;\n}\n', use = { 'src/bill.js': 'import { tax } from "./price.js";\ntax(1);\n' };
  for (const half of ['export function price(a) {\n  try {\n    return a;\n}\n', 'export const note = `open;\n', '/** open\nexport const x = 1;\n']) assert.deepEqual(await listed(t, { 'src/price.js': `export function price(a) {\n  return a;\n}\n${tax}`, ...use }, { 'src/price.js': half + tax }), [], half);
  const python = { 'app/__init__.py': '', 'app/prices.py': 'def price(a):\n    return a\n\ndef tax(a):\n    return a\n', 'app/use.py': 'from app.prices import tax\ntax(1)\n' };
  for (const half of ['def price(a):\n    """open\n    return a\n', 'def price(a):\n    return max(a,\n']) assert.deepEqual(await listed(t, python, { 'app/prices.py': `${half}\ndef tax(a):\n    return a\n` }), [], half);
});

test('both kinds of export, calls in the file itself, and parameters a JavaScript body can do without', async t => {
  const users = { 'src/a.js': 'import { price } from "./price.js";\nprice(1);\n', 'src/b.js': 'import price from "./price.js";\nprice(1);\n' };
  assert.deepEqual(await listed(t, { 'src/price.js': 'export function price(a) { return a; }\nexport default price;\n', ...users }, { 'src/price.js': 'export function price(a, b) { return a; }\nexport default price;\n' }), ['src/a.js:2 (1 argument)', 'src/b.js:2 (1 argument)']);
  // Renamed, but still called by its old name below; one that hides a built-in may go; page scripts share their names.
  const total = '\nexport function total(x) {\n  return price(x);\n}\n';
  assert.deepEqual(await listed(t, { 'src/price.js': `export function price(a) { return a; }${total}`, 'src/a.js': users['src/a.js'] }, { 'src/price.js': `export function cost(a) { return a; }${total}` }), ['src/price.js:3', 'src/a.js:2']);
  assert.deepEqual(await listed(t, { 'src/x.js': 'function fetch(a) { return a; }\nexport const y = () => fetch(1);\n' }, { 'src/x.js': 'export const y = () => fetch(1);\n' }), []);
  assert.deepEqual(await listed(t, { 'js/x.js': 'function price(a) { return a; }\nprice(1);\n' }, { 'js/x.js': 'price(1);\n' }), []);
  assert.deepEqual(await listed(t, { 'app/p.py': 'def price(a):\n    return a\n\ndef total(x):\n    return price(x)\n' }, { 'app/p.py': 'def cost(a):\n    return a\n\ndef total(x):\n    return price(x)\n' }), ['app/p.py:5']);
  const fits = async (body, head = '') => listed(t, { 'src/price.js': 'export function price(a) { return a; }\n', 'src/a.js': users['src/a.js'] }, { 'src/price.js': `${head}export function price(a, b) {\n  ${body}\n  return a;\n}\n` });
  for (const body of ['b = b || {};', 'const c = b ?? 1;', 'if (b === undefined) b = 1;', 'if (!b) return a;', 'b?.();', 'const c = b ? 1 : 2;', 'if (typeof b === "function") b(a);', 'b && b(a);']) assert.deepEqual(await fits(body), [], body);
  assert.deepEqual(await fits('', '/** @param {number} a @param {number|undefined} b */\n'), []);
  for (const body of ['a += b;', 'if (!b) throw new Error("currency missing");', 'if (a || b === undefined) { throw new Error("x"); }']) assert.deepEqual(await fits(body), ['src/a.js:2 (1 argument)'], body);
  // The declaration did not change, only how the body copes: no caller is behind.
  assert.deepEqual(await listed(t, { 'src/price.js': 'export function price(a, b) { return a * (b || 1); }\n', 'src/a.js': users['src/a.js'] }, { 'src/price.js': 'export function price(a, b) { return a * b; }\n' }), []);
});

test('Python: what is ambiguous stays unsaid, what is certain is listed', async t => {
  const module = 'def price(a):\n    return a\n', longer = 'def price(a, b):\n    return a\n';
  const listing = (use, after = longer, before = module, extra = {}) => listed(t, { 'app/__init__.py': '', 'app/prices.py': before, 'app/use.py': use, ...extra }, { 'app/prices.py': after });
  const IMPORT = 'from app.prices import price\n';
  assert.deepEqual(await listing(`${IMPORT}price(1)\nprice(1 < 2)\nprice(\n    [1, 2],  # price(1)\n)\n"""price(1)"""\nprice(lambda x, y: x + y)\n`), ['app/use.py:2 (1 argument)', 'app/use.py:3 (1 argument)', 'app/use.py:4 (1 argument)', 'app/use.py:8 (1 argument)']);
  for (const use of [`${IMPORT}price(1 < 2, "x")\nprice(lambda x, y: x, [1])\nprice(*both)\n`, `${IMPORT}def g(price):\n    return price(1)\n`, 'from other.prices import price\nprice(1)\n', 'import json\njson.price(1)\n']) assert.deepEqual(await listing(use), [], use);
  for (const after of ['from app.money import price\n', 'def cost(a):\n    return a\n\nprice = cost\n', 'try:\n    from fast import price\nexcept ImportError:\n    def price(a, b):\n        return a\n', 'from typing import overload\n\n@overload\ndef price(a: int): ...\n@overload\ndef price(a: str, b: str): ...\ndef price(a, b=None):\n    return a\n', 'def price[T](a: T) -> T:\n    return a\n', '@app.command()\ndef price(a, b):\n    return a\n'])
    assert.deepEqual(await listing(`${IMPORT}price(1)\n`, after), [], after);
  assert.deepEqual(await listing(`${IMPORT}price(1)\n`, 'def cost(a):\n    return a\n'), ['app/use.py:2']);
  // Bound by a list of targets in brackets.
  assert.deepEqual(await listing(`${IMPORT}price(1)\n`, 'def load():\n    return 1, 2\n\n(price, other) = load()\n'), []);
  assert.deepEqual(await listing(`${IMPORT}def g():\n    [other, price] = load()\n    return price(1)\n`), []);
  // Keyword-only and renamed parameters.
  assert.deepEqual(await listing(`${IMPORT}price(body="x")\nprice()\n`, 'def price(to="all", *, body):\n    return to\n', 'def price(to="all"):\n    return to\n'), ['app/use.py:3 (0 arguments)']);
  assert.deepEqual(await listing(`${IMPORT}price(a=1)\nprice(1)\n`, 'def price(amount):\n    return amount\n'), ['app/use.py:2 (passes a=)']);
  // An argument of the same name on its own line binds nothing.
  assert.deepEqual(await listing(`${IMPORT}def g(x):\n    return dict(\n        price=price(x),\n        size=1,\n    )\n`), ['app/use.py:4 (1 argument)']);
  // The standard library, a package that passes on another function of the same name, and one that passes on this one.
  assert.deepEqual(await listed(t, { 'app/__init__.py': '', 'app/json.py': 'def dumps(data):\n    return data\n', 'app/main.py': 'import json\nprint(json.dumps({}))\n' }, { 'app/json.py': 'def dumps(data, pretty):\n    return data\n' }), []);
  const passing = init => ({ 'app/__init__.py': init, 'app/date.py': module, 'main.py': 'from app import price\nprice(1)\n' });
  assert.deepEqual(await listing('', longer, module, passing('from .date import price\n')), []);
  assert.deepEqual(await listing('', longer, module, passing('from .prices import price\n')), ['main.py:2 (1 argument)']);
});

test('a project in a subfolder of its repository, large and generated files', async t => {
  const outer = await project(t, { 'src/util.js': 'export function top(a) { return a; }\n', 'packages/a/src/util.js': 'export function price(a) { return a; }\n', 'packages/a/src/x.js': 'import { top, price } from "./util.js";\nprice(1);\n' });
  await writeFile(path.join(outer, 'packages/a/src/util.js'), 'export function price(a, b) { return a; }\n');
  assert.deepEqual((await staleCalls(path.join(outer, 'packages/a'), 'src/util.js')).map(finding => [finding.name, finding.sites]), [['price', ['src/x.js:2 (1 argument)']]]);
  // 40 changed functions with 150 callers each: every edit of the file waits for this.
  const names = Array.from({ length: 40 }, (_, index) => `f${index}`), body = parameters => names.map(name => `export function ${name}(${parameters}) { return a; }`).join('\n') + '\n';
  const filler = '// a line of a normal source file with some words in it\n'.repeat(200);
  const callers = Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`src/c${index}.js`, `import * as api from "./api.js";\n${names.map(name => `api.${name}(1);`).join('\n')}\n${filler}`]));
  const root = await project(t, { 'src/api.js': body('a'), ...callers, 'dist/bundle.js': body('a') });
  await writeFile(path.join(root, 'src/api.js'), body('a, b')); await writeFile(path.join(root, 'dist/bundle.js'), body('a, b'));
  const started = Date.now();
  const found = await staleCalls(root, 'src/api.js', undefined, 20_000);
  assert.equal(found.reduce((sum, finding) => sum + finding.sites.length, 0), 6000);
  assert.ok(Date.now() - started < 6000, `took ${Date.now() - started} ms`);
  assert.deepEqual(await staleCalls(root, 'dist/bundle.js'), []);
});
