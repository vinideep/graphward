/**
 * 1.8.0, "work in real daily work": edits made through the shell are seen, one config or untested
 * file no longer keeps the other tests from running at the end of a turn, and the caller note
 * reads code (not comments or strings) and follows imports to the edited module.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildGraph } from '../dist/graph/index.js';
import { runHook } from '../dist/hooks/index.js';
import { bindingsOf, callsOf, codeOnly, importsModule } from '../dist/hooks/signature-guard.js';
import { coverageFor, readRecords } from '../dist/verify/index.js';
import { contractQuestions } from '../dist/spec/grounding.js';
import { requestSurface } from '../dist/spec/surface.js';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@t.co', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
async function put(root, files) {
  for (const [file, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), text); }
}
async function project(t, files, hooks = {}, { repositories = ['.'] } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-daily-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await put(root, files);
  for (const repository of repositories) { const at = path.join(root, repository); git(at, 'init', '-q'); await writeFile(path.join(at, '.gitignore'), '.graphward/\nnode_modules/\n'); git(at, 'add', '-A'); git(at, 'commit', '-qm', 'base'); }
  await put(root, { '.graphward/gw.config.json': JSON.stringify({ schemaVersion: 3, providers: { policy: 'native' }, hooks: { stopVerify: 'auto', verifyScope: 'affected', requireValidationOnStop: true, ...hooks } }) });
  await buildGraph(root, { write: true });
  return root;
}
const hook = async (event, root, input) => { const { stdout } = await runHook(event, root, { session_id: 's', cwd: root, ...input }, 'claude-code'); return stdout ? JSON.parse(stdout) : {}; };
const prompt = (root, text = 'go on') => hook('user-prompt-submit', root, { prompt: text });
const bash = (root, command, tool_response = { stdout: '', stderr: '' }) => hook('post-tool-use', root, { tool_name: 'Bash', tool_input: { command }, tool_response });
const note = output => output.hookSpecificOutput?.additionalContext ?? '';
const state = async root => JSON.parse(await readFile(path.join(root, '.graphward/.hooks-state', (await import('node:fs')).readdirSync(path.join(root, '.graphward/.hooks-state')).find(file => /^(?!readonly).*\.json$/.test(file) && file.includes('s'))), 'utf8'));

const PRICE = 'export function price(amount) {\n  return amount * 2;\n}\n';
const NEW_PRICE = 'export function price(amount, currency) {\n  return currency + amount * 2;\n}\n';
const shop = {
  'package.json': JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test test/*.test.js' } }),
  'src/price.js': PRICE,
  'src/cart.js': "import { price } from './price.js';\nexport const cart = items => items.map(item => price(item));\n",
  'src/lonely.js': 'export const lonely = 1;\n',
  'test/price.test.js': 'import test from "node:test";\nimport assert from "node:assert";\nimport { price } from "../src/price.js";\ntest("doubles", () => assert.equal(price(2), 4));\n',
};

test('an edit made through the shell gets the caller note', async t => {
  const root = await project(t, shop, { requireValidationOnStop: false });
  await appendFile(path.join(root, 'src/lonely.js'), '// here before the turn\n');
  await new Promise(resolve => setTimeout(resolve, 20));
  await prompt(root);
  // Nothing was written: a file changed before the turn is not this command's.
  assert.equal(note(await bash(root, 'node scripts/report.js')), '');
  await put(root, { 'src/price.js': NEW_PRICE });
  const found = note(await bash(root, "python3 - <<'PY'\nimport re\nPY"));
  assert.match(found, /`price` now takes 2 argument\(s\) \(was 1\); not updated: .*src\/cart\.js:2 \(1 argument\)/);
  assert.deepEqual((await state(root)).changedFiles, ['src/price.js']);
  // The same finding is not repeated, and a read-only command is not looked at.
  assert.equal(note(await bash(root, 'python3 other.py')), '');
  assert.equal(note(await bash(root, 'cat src/price.js')), '');
});

test('the files Claude Code lists with a command are used, inside the project only', async t => {
  const root = await project(t, shop, { requireValidationOnStop: false });
  await put(root, { 'src/price.js': NEW_PRICE });
  const files = [{ filePath: path.join(root, 'src/price.js') }, { filePath: '/etc/hosts.js' }, { filePath: path.join(root, 'README.md') }, null];
  assert.match(note(await bash(root, './fix.sh', { stdout: '', bashEditDiff: { files } })), /src\/cart\.js:2/);
  assert.deepEqual((await state(root)).changedFiles, ['src/price.js']);
});

test('several repositories in one folder: shell edits and callers are found', async t => {
  const root = await project(t, {
    'api/app/utils.py': 'def total(items):\n    return sum(items)\n',
    'api/app/views.py': 'from app.utils import total\n\ndef view():\n    return total([1])\n',
    'web/src/total.js': 'export const total = a => a;\nconsole.log(total(1));\n',
  }, { requireValidationOnStop: false }, { repositories: ['api', 'web'] });
  await prompt(root);
  await put(root, { 'api/app/utils.py': 'def total(items, tax):\n    return sum(items) + tax\n' });
  const found = note(await bash(root, "sed -i '' 's/items)/items, tax)/' api/app/utils.py"));
  assert.match(found, /GraphWard \(api\/app\/utils\.py\).*not updated: api\/app\/views\.py:4 \(1 argument\)\./);
});

test('one config file or untested file does not keep the other tests from running', async t => {
  const root = await project(t, shop);
  const change = async files => { await put(root, files); return hook('stop', root, {}); };
  // A real failure is reported although lonely.js has no test and package.json changed.
  const failing = await change({ 'src/price.js': 'export function price(amount) {\n  return amount * 3;\n}\n', 'src/lonely.js': 'export const lonely = 2;\n', 'package.json': shop['package.json'].replace('"demo"', '"demo2"') });
  assert.equal(failing.decision, 'block');
  assert.match(failing.reason, /doubles|price\.test\.js/);
  // Fixed: what passed and what was not covered is said, and it is not a full pass.
  const partial = await change({ 'src/price.js': 'export function price(amount) {\n  return 2 * amount;\n}\n' });
  assert.equal(partial.decision, undefined);
  assert.match(partial.systemMessage, /1 affected test file passed\. Not covered by them: src\/lonely\.js \(no test reaches it\); package\.json \(can affect every test\)\./);
  const [record] = await readRecords(root);
  assert.deepEqual([record.verdict, record.requiredChecksSatisfied], ['pass', false]);
  assert.deepEqual(record.affectedSelection.uncovered, { global: ['package.json'], untested: ['src/lonely.js'] });
  assert.equal((await coverageFor(root, ['src/price.js'])).covered, false, 'a partial run vouches for nothing');
  // Nothing changed: neither run nor said again.
  assert.deepEqual(await hook('stop', root, {}), {});
  assert.equal((await readRecords(root)).length, 2);
  // Another edit runs the tests again; the same gap is not repeated, a new failure is.
  assert.deepEqual(await change({ 'src/price.js': 'export function price(amount) {\n  return amount + amount;\n}\n' }), {});
  assert.equal((await readRecords(root)).length, 3);
  assert.equal((await change({ 'src/price.js': 'export function price(amount) {\n  return 0;\n}\n' })).decision, 'block');
});

test('without any test to run, the gap is reported once per session', async t => {
  const root = await project(t, shop);
  await put(root, { 'src/lonely.js': 'export const lonely = 3;\n' });
  assert.match((await hook('stop', root, {})).systemMessage, /not verified in this turn.*no mapped tests for src\/lonely\.js/);
  assert.deepEqual(await hook('stop', root, {}), {});
  assert.match((await hook('stop', root, { session_id: 'next' })).systemMessage, /src\/lonely\.js/);
});

test('a project that wants every change verified is still sent back for a partial run', async t => {
  const root = await project(t, shop, { stopBlockUnverified: true });
  await put(root, { 'src/price.js': 'export function price(amount) {\n  return 2 * amount;\n}\n', 'src/lonely.js': 'export const lonely = 4;\n' });
  const output = await hook('stop', root, {});
  assert.equal(output.decision, 'block');
  assert.match(output.reason, /src\/lonely\.js \(no test reaches it\)/);
});

test('codeOnly empties comments and strings and keeps the layout', () => {
  const js = [
    "const a = 'price(1)'; // price(2)", '/* price(3)', ' price(4) */ price(5);', 'const b = `price(6) ${price(7, `x ${price(8)}`)} price(9)`;',
    "const c = <p>Don't price(10)</p>;", 'const d = /price\\(11\\)/g; const e = 4 / price(12) / 2;', 'const f = "it\\"s price(13)";',
  ].join('\n');
  const code = codeOnly(js, 'js');
  assert.equal(code.length, js.length);
  assert.deepEqual(code.split('\n').map(line => line.length), js.split('\n').map(line => line.length));
  assert.deepEqual([...code.matchAll(/price\((\d+)/g)].map(match => match[1]), ['5', '7', '8', '10', '12']);
  assert.deepEqual(callsOf('price(`a, ${b}, c`, "d, e")', 'price', 'js').map(call => call.args), [2]);
  const py = '"""price(1)\nprice(2)"""\nprice(3)  # price(4)\nx = \'price(5)\' + f"{price}"\nprice("a, b", 2)\n';
  assert.deepEqual(callsOf(py, 'price', 'py'), [{ line: 3, args: 1 }, { line: 5, args: 2 }]);
});

test('importsModule: relative paths, aliases, packages and Python modules', () => {
  const js = (file, specifier, target) => importsModule(file, specifier, target, 'js');
  assert.ok(js('src/a.ts', './price.js', 'src/price.ts'));
  assert.ok(js('test/a.test.ts', '../src/price', 'src/price.ts'));
  assert.ok(js('src/a.ts', './lib', 'src/lib/index.ts'));
  assert.ok(js('src/a.ts', '@/lib/price', 'web/src/lib/price.ts'));
  assert.ok(!js('src/other/a.ts', './price', 'src/price.ts'), 'another file with the same name');
  assert.ok(!js('src/a.ts', 'price', 'src/price.ts'), 'a package');
  const py = (file, specifier, target) => importsModule(file, specifier, target, 'py');
  assert.ok(py('app/views.py', 'app.utils', 'app/utils.py'));
  assert.ok(py('app/views.py', '.utils', 'app/utils.py'));
  assert.ok(py('app/api/views.py', '..utils', 'app/utils.py'));
  assert.ok(py('backend/tests/test_a.py', 'utils', 'backend/utils.py'));
  assert.ok(py('tests/test_a.py', 'pkg.core', 'src/pkg/core.py'));
  assert.ok(!py('scripts/run.py', 'utils', 'app/utils.py'), 'another utils');
  assert.ok(!py('app/api/views.py', '.utils', 'app/utils.py'));
});

test('bindingsOf: aliases, namespaces, defaults and requires', () => {
  const js = (text, isDefault) => { const { names, objects, line } = bindingsOf(text, 'src/a.js', 'price', ['src/price.js'], 'js', isDefault); return [names, objects, line]; };
  assert.deepEqual(js("import {\n  other,\n  price as cost,\n} from './price.js';"), [['cost'], [], 3]);
  assert.deepEqual(js("import * as prices from './price.js';"), [[], ['prices'], undefined]);
  assert.deepEqual(js("import amount from './price.js';", true), [['amount'], [], 1]);
  assert.deepEqual(js("const { price } = require('./price');\nconst all = require('./price');"), [['price'], ['all'], 1]);
  assert.deepEqual(js("// import { price } from './price.js';\nimport { price } from './shop.js';"), [[], [], undefined]);
  const py = text => { const { names, objects } = bindingsOf(text, 'app/views.py', 'price', ['app/shop.py'], 'py'); return [names, objects]; };
  assert.deepEqual(py('from app.shop import (\n    other,  # price\n    price as cost,\n)\n'), [['cost'], []]);
  assert.deepEqual(py('import app.shop as shop\nfrom app import shop as s\nimport app.shop\n'), [[], ['s', 'shop', 'app.shop']]);
  assert.deepEqual(py('from other.shop import price\n'), [[], []]);
});

test('only real callers of the edited function are listed', async t => {
  const root = await project(t, {
    ...shop,
    'src/index.js': "export * from './price.js';\n",
    'src/through.js': "import { price } from './index.js';\nexport const t = price(1);\n",
    'src/named.js': "import * as money from './price.js';\nexport const n = money.price(1);\n",
    'src/good.js': "import { price } from './price.js';\nexport const g = price(1, 'EUR'); // was price(1)\nexport const text = 'price(1)';\n",
    'src/inline.js': "export const i = async () => (await import('./price.js')).price(1);\nexport const o = async () => (await import('./other.js')).price(1);\n",
    'src/same.js': "import './price.js';\nfunction price(a) { return a; }\nexport const s = price(1);\n",
    'src/method.js': "import { other } from './price.js';\nexport const m = shop => shop.price(1);\n",
  }, { requireValidationOnStop: false });
  await prompt(root);
  await put(root, { 'src/price.js': NEW_PRICE });
  const found = note(await hook('post-tool-use', root, { tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/price.js') } }));
  const sites = /not updated: (.*?)\.\s+Update/.exec(found)?.[1].split(', ').sort();
  assert.deepEqual(sites, ['src/cart.js:2 (1 argument)', 'src/inline.js:1 (1 argument)', 'src/named.js:2 (1 argument)', 'src/through.js:2 (1 argument)', 'test/price.test.js:4 (1 argument)']);
});

test('after its first note GraphWard stays silent unless a request really is a new feature', async t => {
  const root = await project(t, shop, { promptContext: 'auto', promptTriage: 'auto', taskGate: 'off' });
  const say = async (text, session_id = 's') => note(await hook('user-prompt-submit', root, { prompt: text, session_id }));
  assert.match(await say('Change price in src/price.js so it rounds to whole numbers'), /src\/price\.js/);
  for (const later of ['Change cart in src/cart.js so it skips empty items', 'Which files call price and what would break?', 'make it a bit nicer', 'yes, go ahead and add the button', 'Fix the bug where price returns NaN for strings'])
    assert.equal(await say(later), '', later);
  assert.match(await say('Add a way to export the cart as a spreadsheet'), /do not edit files yet/);
  assert.match(await say('/graphward feature Change the price rounding'), /asked to specify this feature first/);
  // Another conversation starts afresh, and a message that got no note does not use up the first one.
  assert.equal(await say('hello there', 'other'), '');
  assert.match(await say('Change cart in src/cart.js so it skips empty items', 'other'), /src\/cart\.js/);
});

test('requestSurface: the words, then the files, then the project', async t => {
  const root = await project(t, {
    'web/package.json': '{"dependencies":{"react":"19"}}', 'web/src/util.js': 'export const u = 1;\n', 'web/src/Pay.tsx': 'export const Pay = () => null;\n',
    'cli/package.json': '{"bin":{"kb":"x.js"}}', 'cli/src/a.js': 'export const a = 1;\n',
    'api/pyproject.toml': '[project]\ndependencies = ["fastapi"]\n', 'api/app/core.py': 'x = 1\n', 'api/app/routes.py': '@router.get("/a")\ndef a(): ...\n',
    'tool/pyproject.toml': '[project.scripts]\nt = "t:main"\n', 'tool/t.py': 'x = 1\n', 'lib/pyproject.toml': '[project]\nname = "l"\n', 'lib/l.py': 'x = 1\n',
  }, {});
  const cases = [
    ['Add a `--dry-run` flag', ['web/src/Pay.tsx'], 'command'], ['Make `shop install` print one line', [], 'command'], ['Add dark mode to the settings page', [], 'screen'],
    ['Add a command palette to the editor page', ['web/src/util.js'], 'screen'], ['Put checkout behind a feature flag', ['web/src/util.js'], 'screen'], ['Add an endpoint to cancel an order', [], 'service'],
    ['Show the total number of invoices', ['web/src/util.js'], 'screen'], ['Show the total', ['web/src/Pay.tsx'], 'screen'], ['Show the total', ['cli/src/a.js'], 'command'], ['Print page numbers and a form feed', ['cli/src/a.js'], 'command'],
    ['Allow refunds', ['api/app/core.py'], 'service'], ['Allow refunds', ['api/app/routes.py'], 'service'], ['Allow refunds', ['tool/t.py'], 'command'], ['Allow refunds', ['lib/l.py'], 'library'], ['Allow refunds', [], 'library'],
  ];
  for (const [request, files, expected] of cases) assert.equal(await requestSurface(root, request, files), expected, `${request} ${files}`);
});

test('questions about a screen or an endpoint never speak of exit codes and --json', async t => {
  const root = await project(t, { 'package.json': '{"dependencies":{"next":"16"}}', 'app/pay.tsx': 'export const Pay = () => { console.error("Payment failed"); return null; };\n' }, {});
  const ask = async request => (await contractQuestions(root, request, ['app/pay.tsx'], { always: true })).map(({ question, options }) => [question, ...options].join(' '));
  for (const request of ['Add dark mode to the settings page', 'Add an endpoint to cancel an order', 'Show a warning when the card is about to expire', 'Let users delete an invoice', 'Refuse payments below one euro', 'Show a clear error instead of the blank screen', 'Add a list of recent payments']) {
    const questions = await ask(request);
    assert.ok(questions.length >= 1 && questions.length <= 6, `${request}: ${questions.length}`);
    assert.doesNotMatch(questions.join('\n'), /--json|\bexit\b|stderr|stdout|\bcommands?\b/i, request);
  }
  assert.match((await ask('Add dark mode to the settings page')).join(), /remembered, and where/);
  assert.match((await ask('Add an endpoint to cancel an order')).join(), /same request arrives twice/);
  assert.match((await ask('Let users delete an invoice')).join(), /can it be undone/);
  // Command-line projects keep their questions.
  assert.match((await ask('Add a `pay list` command')).join(), /--json/);
});

test('graphward status shows what the hooks did lately, as counts', async t => {
  const root = await project(t, shop, { promptContext: 'auto', promptTriage: 'auto', taskGate: 'off' });
  await writeFile(path.join(root, '.graphward/install-manifest.json'), '{}');
  const { readActivity, activityLines } = await import('../dist/hooks/activity.js');
  assert.equal(await readActivity(root), undefined, 'nothing to say before the first session');
  await prompt(root, 'Change price in src/price.js so it takes a currency');
  await prompt(root, '<task-notification>\n<task-id>x</task-id>\n<status>completed</status>\n</task-notification>');
  await new Promise(resolve => setTimeout(resolve, 20));
  await put(root, { 'src/price.js': NEW_PRICE });
  await bash(root, 'python3 fix.py');
  assert.equal((await hook('stop', root, {})).decision, 'block', 'price(2) is NaN now');
  await put(root, { 'src/price.js': 'export function price(amount) {\n  return amount + amount;\n}\n' });
  await hook('post-tool-use', root, { tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/price.js') } });
  for (let i = 0; i < 3; i++) assert.deepEqual(await hook('stop', root, {}), {}, 'stopping again on the same files counts once');
  const activity = await readActivity(root);
  assert.deepEqual(activity.requests, { total: 1, withNote: 1, automatic: 1 });
  assert.deepEqual(activity.edits, { files: 2, throughShell: 1 });
  assert.equal(activity.callerNotes, 1);
  assert.deepEqual(activity.tests, { passed: 1, partly: 0, failed: 1, notRun: 0 });
  assert.equal(activity.errors.total, 0);
  const text = activityLines(activity).join('\n');
  assert.match(text, /Source files edited: 2 \(1 through the shell\)/);
  assert.match(text, /End-of-turn tests: 1 passed, 0 passed for part of the change, 1 failed and sent back, 0 not run/);
  // The log holds no prompt and no code.
  const log = await readFile(path.join(root, '.graphward/.hooks-state/events.jsonl'), 'utf8');
  assert.doesNotMatch(log, /currency|amount|fix\.py|src\/price/);
  // Older events are left out, broken lines are skipped.
  assert.equal(await readActivity(root, 7, Date.now() + 8 * 86_400_000), undefined);
});

test('status says what to do when tests never run or the approval gate is on', async () => {
  const { activityLines } = await import('../dist/hooks/activity.js');
  const text = activityLines({ since: '2026-12-20T00:00:00Z', requests: { total: 3, withNote: 1, automatic: 0 }, edits: { files: 4, throughShell: 0 }, callerNotes: 0, heldBack: { total: 5, approval: 4, questions: 1 }, tests: { passed: 0, partly: 0, failed: 0, notRun: 3, lastReason: 'pytest is not installed.' }, errors: { total: 1, last: 'TypeError: x' } }).join('\n');
  assert.match(text, /held back: 5 \(1 until the user was asked, 4 by the approval gate\)/);
  assert.match(text, /Set `taskGate` to "off"/);
  assert.match(text, /mostly did not run at the end of a turn\. Latest reason: pytest is not installed\./);
  assert.match(text, /Latest hook error: TypeError: x/);
});
