/**
 * 1.8.0: the cases an independent review of "work in real daily work" found, one test per rule.
 * Shell edits, end-of-turn runs that cover part of a change, notes later in a conversation, the
 * questions for a feature, and the counts in `graphward status`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildGraph } from '../dist/graph/index.js';
import { runHook } from '../dist/hooks/index.js';
import { activityLines, EVENT_LOG_MAX_BYTES, readActivity, recordEvent } from '../dist/hooks/activity.js';
import { contractQuestions } from '../dist/spec/grounding.js';
import { requestSurface } from '../dist/spec/surface.js';
import { answersOpenQuestions, newFeatureIn, triageRequest } from '../dist/aidlc/triage.js';
import { readRecords, runningVerification, runVerification } from '../dist/verify/index.js';
import { programsStarted } from '../dist/verify/started-tests.js';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@t.co', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function put(root, files) {
  for (const [file, text] of Object.entries(files)) {
    if (text === null) { await rm(path.join(root, file)); continue; }
    await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), text);
  }
}
async function project(t, files, hooks = {}, repositories = ['.']) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-cases-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await put(root, files);
  for (const repository of repositories) { const at = path.join(root, repository); await writeFile(path.join(at, '.gitignore'), '.graphward/\nnode_modules/\n'); git(at, 'init', '-q'); git(at, 'add', '-A'); git(at, 'commit', '-qm', 'base'); }
  await put(root, { '.graphward/install-manifest.json': '{}', '.graphward/gw.config.json': JSON.stringify({ schemaVersion: 3, providers: { policy: 'native' }, hooks: { stopVerify: 'auto', verifyScope: 'affected', requireValidationOnStop: true, earlyVerify: 'off', ...hooks } }) });
  await buildGraph(root, { write: true });
  return root;
}
const on = host => async (event, root, input = {}) => { const { stdout } = await runHook(event, root, { session_id: 's', cwd: root, ...input }, host); return stdout ? JSON.parse(stdout) : {}; };
const hook = on('claude-code');
const note = output => output.hookSpecificOutput?.additionalContext ?? output.additional_context ?? output.additionalContext ?? '';
const said = output => output.systemMessage ?? output.reason ?? '';
/** A shell command as Claude Code reports it: before, what it writes, after. */
async function shell(root, command, work = async () => {}, { session = 's', tool = 'Bash', cwd = root, response = { stdout: '', stderr: '' }, id = `${Math.random()}` } = {}) {
  const input = { session_id: session, tool_name: tool, tool_input: { command }, tool_use_id: id, cwd };
  await hook('pre-tool-use', root, input);
  await work();
  return note(await hook('post-tool-use', root, { ...input, tool_response: response }));
}
const edit = (root, file, session = 's') => hook('post-tool-use', root, { session_id: session, tool_name: 'Edit', tool_input: { file_path: path.join(root, file) } });

const NEW_PRICE = 'export function price(amount, currency) {\n  return currency + amount * 2;\n}\n';
const priceTest = 'import test from "node:test";\nimport assert from "node:assert";\nimport { price } from "../src/price.js";\ntest("doubles", () => assert.equal(price(2), 4));\n';
const shop = {
  'package.json': JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test test/*.test.js' } }),
  'src/price.js': 'export function price(amount) {\n  return amount * 2;\n}\n',
  'src/cart.js': "import { price } from './price.js';\nexport const cart = items => items.map(item => price(item));\n",
  'src/lonely.js': 'export const lonely = 1;\n',
  'test/price.test.js': priceTest,
};
const HARMLESS = 'export function price(amount) {\n  return amount + amount;\n}\n';
const quietStop = { requireValidationOnStop: false };

test('shell edits: only what this command wrote, whatever else happens meanwhile', async t => {
  const root = await project(t, shop, quietStop);
  await hook('user-prompt-submit', root, { prompt: 'go on' });
  await hook('user-prompt-submit', root, { prompt: 'go on', session_id: 'two' });
  // Another session's edit, before the command and while it runs.
  await put(root, { 'src/price.js': NEW_PRICE });
  await edit(root, 'src/price.js', 'two');
  await sleep(20);
  assert.equal(await shell(root, 'node scripts/report.js'), '', 'written before this command');
  await put(root, { 'src/price.js': HARMLESS });
  assert.equal(await shell(root, 'node scripts/report.js', async () => { await put(root, { 'src/price.js': NEW_PRICE }); await edit(root, 'src/price.js', 'two'); }), '', 'written by the other session');
  // A parallel edit and a message from the host arrive before the command ends.
  await put(root, { 'src/price.js': HARMLESS });
  await sleep(20);
  assert.match(await shell(root, 'node codemod.js', async () => {
    await put(root, { 'src/price.js': NEW_PRICE }); await sleep(20);
    await hook('post-tool-use', root, { agent_id: 'sub', tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/lonely.js') } });
    await hook('user-prompt-submit', root, { prompt: '<task-notification>\n<task-id>x</task-id>\n<status>completed</status>\n</task-notification>' });
  }), /src\/cart\.js:2/);
});

test('shell edits of a command that failed are found with the next tool call', async t => {
  const root = await project(t, shop, quietStop);
  await hook('user-prompt-submit', root, { prompt: 'go on' });
  // Claude Code reports no end of a command that exits with an error.
  const failing = { tool_name: 'Bash', tool_use_id: 'f', tool_input: { command: 'node codemod.mjs && npm test' } };
  await hook('pre-tool-use', root, failing);
  await sleep(10);
  await put(root, { 'src/price.js': NEW_PRICE });
  assert.match(note(await hook('post-tool-use', root, { tool_name: 'Bash', tool_use_id: 'r', tool_input: { command: 'cat src/price.js' } })), /src\/cart\.js:2/);
  assert.equal(await shell(root, 'npm test'), '', 'said once');
  // Looked at once: what is written after that call is the user's or another session's.
  await put(root, { 'src/lonely.js': 'export const lonely = 3;\n' });
  await hook('post-tool-use', root, { tool_name: 'Read', tool_use_id: 'r2', tool_input: { file_path: path.join(root, 'src/lonely.js') } });
  assert.deepEqual(JSON.parse(await readFile(path.join(root, '.graphward/.hooks-state/s.json'), 'utf8')).changedFiles, ['src/price.js']);
  await put(root, { 'src/lonely.js': shop['src/lonely.js'] });
  // A new message ends the search: what the user changes by hand is not the agent's.
  await hook('pre-tool-use', root, { ...failing, tool_use_id: 'g' });
  await sleep(10);
  await hook('user-prompt-submit', root, { prompt: 'I changed something, go on' });
  await put(root, { 'src/lonely.js': 'export const lonely = 2;\n' });
  await edit(root, 'src/cart.js');
  assert.deepEqual(JSON.parse(await readFile(path.join(root, '.graphward/.hooks-state/s.json'), 'utf8')).changedFiles, ['src/price.js', 'src/cart.js']);
});

test('shell edits of two sessions at the same time go to the one that can have made them', async t => {
  for (const [writer, other, both] of [['node codemod.mjs && npm test', 'npm run lint', false], ['node codemod.mjs', 'npx eslint src && cat a.txt', false], ['node a.mjs', 'node b.mjs', true]]) {
    const root = await project(t, shop, quietStop);
    let second;
    const first = await shell(root, writer, async () => {
      second = await shell(root, other, async () => { await sleep(10); await put(root, { 'src/price.js': NEW_PRICE }); }, { session: 'two' });
    });
    assert.match(first, /src\/cart\.js:2/, writer);
    assert[both ? 'match' : 'doesNotMatch'](second, /src\/cart\.js:2/, other);
  }
});

test('a project in a subfolder of its repository: scripts are seen and its tests run', async t => {
  const top = await project(t, { 'README.md': 'x\n', ...Object.fromEntries(Object.entries(shop).map(([file, text]) => [`web/${file}`, text])) });
  const root = path.join(top, 'web');
  await put(root, { '.graphward/install-manifest.json': '{}', '.graphward/gw.config.json': await readFile(path.join(top, '.graphward/gw.config.json'), 'utf8') });
  await buildGraph(root, { write: true });
  await put(top, { 'README.md': 'y\n' });
  assert.match(await shell(root, 'node codemod.mjs', () => put(root, { 'src/price.js': NEW_PRICE })), /src\/cart\.js:2/);
  assert.match(said(await hook('stop', root)), /ran the affected tests for your change \(1 test file\(s\)\) and they failed/);
});

test('a codemod gets one short note per file', async t => {
  const names = Array.from({ length: 8 }, (_, index) => `m${index}`);
  const root = await project(t, { ...shop, ...Object.fromEntries(names.flatMap(name => [[`src/${name}.js`, `export function ${name}(a) { return a; }\n`], ...[1, 2, 3, 4].map(at => [`src/use${at}-${name}.js`, `import { ${name} } from "./${name}.js";\n${name}(1);\n`])])) }, quietStop);
  const text = await shell(root, 'node codemod.mjs', () => put(root, Object.fromEntries(names.map(name => [`src/${name}.js`, `export function ${name}(a, b) { return a + b; }\n`]))));
  assert.equal(text.split('\n').length, 8);
  assert.match(text, /src\/use1-m0\.js:2 \(1 argument\), src\/use2-m0\.js:2 \(1 argument\) \(\+2 more\)\./);
  assert.ok(text.length < 3_500, `${text.length} characters`);
  await edit(root, 'src/m0.js');
  assert.equal(note(await edit(root, 'src/m0.js')), '', 'the same finding, however much of it was shown');
});

test('shell edits: a file moved into place, and any shell tool', async t => {
  for (const tool of ['Bash', 'PowerShell']) {
    const root = await project(t, shop, quietStop);
    await writeFile(path.join(root, 'new.txt'), NEW_PRICE);
    await sleep(30);
    assert.match(await shell(root, 'mv new.txt src/price.js', () => rename(path.join(root, 'new.txt'), path.join(root, 'src/price.js')), { tool }), /src\/cart\.js:2/, tool);
  }
  const root = await project(t, shop, quietStop), antigravity = on('antigravity-cli');
  const input = { tool_name: 'run_command', tool_input: { command: 'node codemod.js', CommandLine: 'node codemod.js' } };
  await antigravity('pre-tool-use', root, input);
  await put(root, { 'src/price.js': NEW_PRICE });
  await antigravity('post-tool-use', root, input);
  assert.deepEqual(JSON.parse(await readFile(path.join(root, '.graphward/.hooks-state/s.json'), 'utf8')).changedFiles, ['src/price.js']);
  assert.deepEqual((await readActivity(root)).edits, { files: 1, throughShell: 1 });
});

test('shell edits in a folder of several repositories, wherever the command ran', async t => {
  const before = 'def total(items):\n    return sum(items)\n', after = 'def total(items, tax):\n    return sum(items) + tax\n';
  const files = { 'api/app/__init__.py': '', 'api/app/utils.py': before, 'api/app/views.py': 'from app.utils import total\n\ndef view():\n    return total([1])\n', 'web/index.js': 'export const a = 1;\n' };
  for (const [command, folder] of [["sed -i '' 's/a/b/' app/utils.py", 'api'], ["cd api && sed -i '' 's/a/b/' app/utils.py", '.'], ['python3 fix.py', '.'], ["sed -i '' 's/a/b/' api/app/utils.py", '.']]) {
    const root = await project(t, files, quietStop, ['api', 'web']);
    assert.match(await shell(root, command, () => put(root, { 'api/app/utils.py': after }), { cwd: path.join(root, folder) }), /api\/app\/views\.py:4/, command);
  }
});

test('a partial run stays partial: the agent\'s own narrow run, `gw verify`, and a handoff', async t => {
  const root = await project(t, shop);
  await put(root, { 'src/price.js': HARMLESS, 'src/lonely.js': 'export const lonely = (((;\n' });
  const ran = command => hook('post-tool-use', root, { tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: '# tests 1\n# pass 1\n# fail 0\n', stderr: '' } });
  await ran('node --test test/price.test.js');
  assert.match(said(await hook('stop', root)), /1 affected test file passed\. Not covered by them: src\/lonely\.js \(found no test that imports or starts it\)/);
  assert.equal((await readRecords(root))[0].affectedSelection.uncovered.untested[0], 'src/lonely.js');
  const { createPortableHandoff, renderHandoffMarkdown } = await import('../dist/flight/portable.js');
  assert.match(renderHandoffMarkdown(await createPortableHandoff(root)), /passed for part of the change \(not covered: src\/lonely\.js \(found no test that imports or starts it\)\)/);
  // The whole suite does cover it, as long as nothing changed since.
  await ran('npm test');
  assert.deepEqual(await hook('stop', root, { session_id: 's' }), {});
  await put(root, { 'package.json': shop['package.json'].replace('demo', 'demo2') });
  assert.match(said(await hook('stop', root)), /package\.json \(can affect every test\)/);
});

test('gw verify does not take the result of a live run that covers part of the change', { timeout: 60_000 }, async t => {
  const root = await project(t, { ...shop, 'test/price.test.js': `${priceTest}test("slow", () => new Promise(resolve => setTimeout(resolve, 4000)));\n`, 'test/start.test.js': 'import test from "node:test";\nimport { execFileSync } from "node:child_process";\ntest("starts", () => { execFileSync(process.execPath, ["src/lonely.js"]); });\n' });
  await put(root, { 'src/price.js': HARMLESS, 'src/lonely.js': 'export const lonely = (((;\n' });
  const environment = { ...process.env, NODE_TEST_CONTEXT: undefined, GRAPHWARD_NO_BACKGROUND_VERIFY: '1' };
  const stopping = hook('stop', root);
  for (let i = 0; i < 200 && !await runningVerification(root); i++) await sleep(50);
  const verify = spawn(process.execPath, [path.resolve('dist/cli/index.js'), 'verify', root], { env: environment, stdio: 'ignore' });
  const code = await new Promise(resolve => verify.on('exit', resolve));
  await stopping;
  assert.equal(code, 1, 'the whole suite fails on the broken file');
});

test('an earlier result is used again only for exactly the same project', async t => {
  const config = strict => JSON.stringify({ compilerOptions: { strict } });
  const root = await project(t, { ...shop, 'tsconfig.json': config(true), 'test/price.test.js': `${priceTest}import { readFileSync } from "node:fs";\ntest("strict", () => assert.ok(JSON.parse(readFileSync("tsconfig.json", "utf8")).compilerOptions.strict));\n` });
  await put(root, { 'src/price.js': HARMLESS, 'tsconfig.json': config(false) });
  assert.equal((await hook('stop', root)).decision, 'block');
  await put(root, { 'tsconfig.json': config(true) });
  assert.deepEqual(await hook('stop', root, { stop_hook_active: true }), {}, 'the configuration was the fault, and it is fixed');
  // A file that was put back, and another commit, make a partial pass old.
  const second = await project(t, { ...shop, 'src/cart.js': 'import * as all from "./price.js";\nexport const cart = items => items.map(item => (all.net ?? all.price)(item));\n', 'test/cart.test.js': 'import test from "node:test";\nimport { cart } from "../src/cart.js";\ntest("cart", () => { if (cart([1])[0] !== 2) throw new Error("wrong"); });\n' });
  await put(second, { 'src/price.js': `${HARMLESS}export const net = price;\n`, 'src/cart.js': 'import { net } from "./price.js";\nexport const cart = items => items.map(item => net(item));\n', 'src/lonely.js': 'export const lonely = 2;\n' });
  assert.match(said(await hook('stop', second)), /2 affected test files passed\. Not covered by them: src\/lonely\.js/);
  git(second, 'checkout', '-q', '--', 'src/price.js');
  assert.equal((await hook('stop', second)).decision, 'block', 'cart.js needs `net`');
});

test('with many affected tests and an untested file, the note says how many ran and the rest follow', { timeout: 60_000 }, async t => {
  const tests = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`test/t${index}.test.js`, `import test from "node:test";\nimport { price, other } from "../src/price.js";\ntest("t", () => { if (price(1) !== 2 || ${index} > 9 && other() !== 1) throw new Error("other is wrong"); });\n`]));
  const root = await project(t, { ...shop, ...tests, 'src/price.js': `${shop['src/price.js']}export const other = () => 1;\n` });
  await put(root, { 'src/price.js': `${HARMLESS}export const other = () => 2;\n`, 'src/lonely.js': 'export const lonely = 2;\n' });
  process.env.GRAPHWARD_BACKGROUND_VERIFY = '1';
  try {
    const first = await hook('stop', root);
    assert.match(said(first), /^GraphWard: \d of 13 affected test files passed, the ones closest to the change\. Not covered by them: src\/lonely\.js/);
    for (let i = 0; i < 400 && (await readRecords(root))[0]?.origin !== 'background'; i++) await sleep(50);
    const [record] = await readRecords(root);
    assert.equal(record.origin, 'background');
    assert.equal(record.affectedSelection.tests.length, 13);
    assert.match((await hook('stop', root)).reason, /wider affected tests .* FAILED/);
    assert.equal((await readActivity(root)).tests.failed, 1, 'a failure found in the background counts');
  } finally { delete process.env.GRAPHWARD_BACKGROUND_VERIFY; }
});

test('what was not covered is named for what it is, and said again only when it differs', async t => {
  const root = await project(t, {
    ...shop, 'src/a.js': 'export * from "./b.js";\n', 'src/b.js': 'export * from "./c.js";\n', 'src/c.js': 'export * from "./d.js";\n', 'src/d.js': 'export const d = 1;\n', 'src/gone.js': 'export const gone = 1;\n',
    'test/a.test.js': 'import test from "node:test";\nimport { d } from "../src/a.js";\ntest("d", () => { if (d !== 1) throw new Error("d"); });\n',
  });
  await put(root, { 'src/price.js': HARMLESS, 'src/d.js': 'export const d = 1; // one\nexport const e = 2;\n', 'src/gone.js': null, 'src/lonely.js': 'export const lonely = 2;\n' });
  assert.match(said(await hook('stop', root)), /Not covered by them: src\/lonely\.js \(found no test that imports or starts it\); src\/d\.js \(only tests several imports away reach it\); src\/gone\.js \(deleted\)\./);
  // Two different changes whose tests take too long are two gaps; the same one is said once.
  const slow = name => `import test from "node:test";\nimport "../src/${name}.js";\ntest("slow", () => new Promise(resolve => setTimeout(resolve, 8000)));\n`;
  const other = await project(t, { ...shop, 'src/other.js': 'export const other = 1;\n', 'test/price.test.js': slow('price'), 'test/other.test.js': slow('other') }, { stopVerifyTimeoutMs: 1000 });
  await put(other, { 'src/price.js': HARMLESS });
  assert.match(said(await hook('stop', other)), /did not finish within/);
  git(other, 'commit', '-qam', 'price');
  await put(other, { 'src/other.js': 'export const other = 2;\n' });
  assert.match(said(await hook('stop', other)), /did not finish within/);
  for (let i = 0; i < 2; i++) assert.deepEqual(await hook('stop', other), {});
  assert.deepEqual((({ timedOut, notRun }) => ({ timedOut, notRun }))((await readActivity(other)).tests), { timedOut: 2, notRun: 0 });
});

test('edits made while Stop runs the tests are not forgotten', async t => {
  const root = await project(t, { 'app/package.json': shop['package.json'], 'app/src/price.js': shop['src/price.js'], 'app/src/lonely.js': shop['src/lonely.js'], 'app/test/price.test.js': `${priceTest}test("slow", () => new Promise(resolve => setTimeout(resolve, 1500)));\n` }, {}, ['app']);
  await put(root, { 'app/src/price.js': HARMLESS, 'app/src/lonely.js': 'export const lonely = 2;\n' });
  await edit(root, 'app/src/price.js'); await edit(root, 'app/src/lonely.js');
  const stopping = hook('stop', root);
  await sleep(300);
  await put(root, { 'app/src/late.js': 'export const late = 1;\n' });
  await edit(root, 'app/src/late.js');
  await stopping;
  const state = JSON.parse(await readFile(path.join(root, '.graphward/.hooks-state/s.json'), 'utf8'));
  assert.deepEqual(state.changedFiles, ['app/src/price.js', 'app/src/lonely.js', 'app/src/late.js']);
});

test('parallel tool calls of one session each keep their entry', async t => {
  const files = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`src/f${index}.js`, `export const f${index} = 1;\n`]));
  const root = await project(t, { ...shop, ...files }, quietStop);
  await Promise.all(Object.keys(files).map(file => edit(root, file)));
  assert.equal(JSON.parse(await readFile(path.join(root, '.graphward/.hooks-state/s.json'), 'utf8')).changedFiles.length, 12);
});

test('newFeatureIn: what was said before does not hide a new feature, an answer stays one', () => {
  const open = { gateOff: true, autoApproveAll: true, autoApproveConcrete: true };
  for (const message of ['Great. Now add a way to export the invoices', 'Ok, now let users archive a project', 'Perfect! Add support for several currencies', 'Yes. Now add a way to export the invoices', 'Sure, but first add an endpoint to cancel an order', 'Add a page where users can compare these items and share the comparison'])
    assert.ok(newFeatureIn(message, open), message);
  for (const message of ['yes, add the export', 'Great, go ahead with those changes', 'Sure, do it', 'add the export as you suggested', 'thanks', 'Great.', 'ok implement these items', 'what does it print?'])
    assert.equal(newFeatureIn(message, open), undefined, message);
  assert.equal(newFeatureIn('Ok, let users archive a project', open, true), undefined, 'can be the answer to an open question');
  for (const message of ['But let users choose the format', 'So let users download it from the cart page', 'Now that I think of it, let users choose the format', 'And let users pick the columns', 'First option for both, and let users pick the columns'])
    assert.equal(newFeatureIn(message, open, true), undefined, message);
  // The next step of the same work, its tests and its documents: nothing to ask about.
  for (const message of ['Perfect, implement option 2', 'Ok, implement it', 'Great, now create a PR', 'Great, add tests for it too', 'Looks good, add a test for the empty cart', 'Ok, create the migration', 'Great, add it to the README', 'Next, implement step 3 of the plan',
    'Now implement phase 2', 'Now add tests', 'Ok, add the CSV export', 'Nice. Add a comment explaining the regex', 'Good, now add error handling', 'Now add types to the helper', 'Can you add a changelog entry', 'Great, do the same for orders', 'Now add the rest', 'Good. Add unit tests that cover the empty list',
    'Now build the second one', 'Add a section about exports to the README', 'Now apply that to the other pages', 'Then add a few integration tests for the export command', 'Next, add logging around the payment call', 'Add doc comments', 'Now write the docs for the new endpoint'])
    assert.equal(newFeatureIn(message, open), undefined, message);
  for (const message of ['Great. Now let users add comments to blog posts', 'Now add comments to blog posts so readers can discuss them', 'Next, add a test mode to the payment page so shops can try it out', 'Ok, now add logging in with Google', 'Now add a way to export the report so that finance can use it',
    'Can you make it possible for users to export their orders?', 'Now make this app work offline', 'Next, let two users edit the same document', 'Now let users upgrade the plan they are on', 'Add a documentation search to the site', 'Commit this. Now let users archive a project', 'Now add an audit log of all price changes that admins can see', 'Great, let users archive projects too'])
    assert.ok(newFeatureIn(message, open), message);
  assert.ok(newFeatureIn('Ok, next: add dark mode to the settings page', open, true));
});

const conversation = { promptContext: 'auto', promptTriage: 'auto', taskGate: 'off', requireValidationOnStop: false };
const FEATURE = 'Add a way for customers to export their invoices';
test('later in a conversation: small steps of the work go through, features for people are asked about', () => {
  const open = { gateOff: true };
  for (const message of ['Add a console.log so I can see the value', 'Add the missing import and rerun the tests', 'Add a try/catch around the fetch call', 'Add a check that amount is a number', 'Add a missing await in src/cart.js', 'Also add a newline at the end of the file', 'Now implement the TODO you left in orders.ts', 'Add a constant for the 30 second timeout',
    'Create a new branch for this and commit', 'Also add an aria-label to the icon button', 'Add a null check there', 'Also handle the empty list case', 'Now make the button blue', 'Add an index on created_at for that query', 'Now do the frontend part', 'Add a loading spinner while it fetches', 'Now add the new column to the CSV export', 'Add a feature flag around this change', 'Also let users undo it', 'Now write the CSS for it', 'Add an option to the config for the port'])
    assert.equal(newFeatureIn(message, open), undefined, message);
  for (const message of ['Add audit logging for admin actions', 'Now add activity logging so admins can see who changed what', 'Add a migration from Trello so teams can import their boards', 'Add release notes to the app so users see what changed', 'Add comments to files so teammates can discuss them', 'Let customers pay with PayPal as well', 'Allow people to sign in with Google too',
    'Send them a reminder email the day before the booking', 'Create documentation for each product that customers can download', 'Next feature: users can pin chats', 'Add a CSV export for invoices', 'Give admins a way to impersonate users', 'Now we need push notifications', 'Add a `gw claims remove` command so I can delete claims I added by mistake'])
    assert.ok(newFeatureIn(message, open), message);
  // While questions are open, these answer them.
  for (const message of ['Ok now just use your best judgement and build it', 'Use the defaults and implement it', 'Now go with the first and add a CSV button', 'Comma separated, and add a header row', 'Another thing, users should also be able to choose the date range', 'Now only admins, add a role check', 'Just add it to the orders page', 'But add a confirmation dialog first', 'Go with your recommendations but add a total row']) {
    assert.equal(newFeatureIn(message, open, true), undefined, message);
    const { lane } = triageRequest(message, [], open);
    assert.ok(lane === 'answer' || answersOpenQuestions(message, lane), message);
  }
  for (const message of ['Fix the rounding in src/price.js', 'Make it nicer', 'Add a page where admins see failed payments']) assert.equal(answersOpenQuestions(message, triageRequest(message, [], open).lane), false, message);
});

test('later in a conversation: a vague message leaves the open questions open', async t => {
  const root = await project(t, shop, conversation);
  const say = prompt => hook('user-prompt-submit', root, { prompt });
  const tryEdit = () => hook('pre-tool-use', root, { tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/price.js') } });
  await say('Rename price to cost in src/price.js');
  assert.match(note(await say(`Great. Now ${FEATURE[0].toLowerCase()}${FEATURE.slice(1)}`)), /do not edit files yet|spec_session/i);
  assert.equal(note(await say('Make it nicer')), '');
  assert.equal((await tryEdit()).hookSpecificOutput?.permissionDecision, 'deny');
  // An answer to the questions is one; turning to something else is not.
  await say(`Now ${FEATURE}`);
  assert.match(note(await say('Ok, next: add dark mode to the settings page')), /new feature/);
  assert.match(note(await say('Ok, your recommendations are fine')), /previous request/);
});

test('with the approval gate the instruction comes whenever an edit will be held', async t => {
  const root = await project(t, shop, { ...conversation, taskGate: 'auto-low-risk' });
  const say = prompt => hook('user-prompt-submit', root, { prompt });
  await say('What does src/price.js do?');
  await say('Fix the rounding in src/price.js so that price(0.1) returns 0.2');
  assert.match(note(await say('Refactor src/price.js so the currency is a parameter')), /approval/);
});

test('hosts that count and deliver prompts in their own way', async t => {
  // Copilot delivers the note with the first tool call; a second message before it does not lose it.
  const root = await project(t, shop, conversation), copilot = on('github-copilot');
  await copilot('user-prompt-submit', root, { prompt: 'Change price in src/price.js so it takes a currency' });
  await copilot('user-prompt-submit', root, { prompt: 'Change price in src/price.js so it takes a currency and a rate' });
  assert.match(JSON.stringify(await copilot('post-tool-use', root, { tool_name: 'Read', tool_input: { file_path: 'src/price.js' } })), /GraphWard/);
  assert.deepEqual((await readActivity(root)).requests, { total: 2, withNote: 1, automatic: 0 });
  // Antigravity's hook runs before every model call.
  const second = await project(t, shop, conversation), antigravity = on('antigravity-cli');
  for (let i = 0; i < 5; i++) await antigravity('user-prompt-submit', second, { prompt: 'Change price in src/price.js so it takes a currency' });
  // A sub-agent's task and GraphWard's own message are nobody's request.
  await on('cursor')('user-prompt-submit', second, { prompt: 'Look for callers', subagent: true });
  assert.deepEqual((await readActivity(second)).requests, { total: 1, withNote: 1, automatic: 0 });
  // Command Code has no prompt event: the request is read with a tool call.
  const third = await project(t, shop, conversation), session = path.join(third, '.graphward/session.jsonl');
  await writeFile(session, `${JSON.stringify({ message: { role: 'user', content: 'Change price in src/price.js so it takes a currency', meta: { source: 'user' } } })}\n`);
  for (let i = 0; i < 2; i++) await on('commandcode')('post-tool-use', third, { tool_name: 'read_file', tool_input: {}, transcript_path: session });
  assert.deepEqual((await readActivity(third)).requests, { total: 1, withNote: 1, automatic: 0 });
});

test('what a request asks for decides the questions, also in a web project', async t => {
  const next = await project(t, { 'package.json': '{"name":"w","dependencies":{"react":"19","next":"16"}}', 'app/orders/page.tsx': 'export default function Orders() { return <ul />; }\n' });
  const express = await project(t, { 'package.json': '{"name":"s","dependencies":{"express":"5"}}', 'src/app.js': 'import express from "express";\nconst app = express();\napp.get("/orders", (req, res) => res.json([]));\n' });
  const tool = await project(t, { 'package.json': '{"name":"kb","bin":{"kb":"cli.js"}}', 'cli.js': 'process.argv;\n' });
  for (const [root, file, surface, requests] of [
    [next, 'app/orders/page.tsx', 'service', ['Add an API route for cancelling an order', 'Add an API that returns the orders of a customer', 'Add a GraphQL API for orders']],
    [next, 'app/orders/page.tsx', 'screen', ['Let admins cancel an order', 'Show a banner when the API is down', 'Add a command to the menu that archives an order']],
    [express, 'src/app.js', 'command', ['Add a command to clean old orders', 'Add a management command that deletes old orders', 'Add an npm script that seeds the database']],
    [express, 'src/app.js', 'service', ['Let customers cancel an order', 'Add a slash command to list the orders']],
    [tool, 'cli.js', 'command', ['Add support for reading items from an HTTP API', 'Add an option to filter the list by date']],
  ]) for (const request of requests) assert.equal(await requestSurface(root, request, [file]), surface, request);
});

test('a test that starts the changed file as a program runs at Stop', async t => {
  const starts = body => `import test from "node:test";\nimport assert from "node:assert";\nimport path from "node:path";\nimport { fileURLToPath } from "node:url";\nimport { execFileSync } from "node:child_process";\n${body}\n`;
  for (const cli of ['const cli = "src/cli.js";', 'const cli = path.join(process.cwd(), "src", "cli.js");', 'const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));']) {
    const root = await project(t, { ...shop, 'src/cli.js': 'console.log("a");\n', 'test/cli.test.js': starts(`${cli}\ntest("prints a", () => assert.equal(execFileSync(process.execPath, [cli], { encoding: "utf8" }), "a\\n"));`) });
    await hook('user-prompt-submit', root, { prompt: 'go on' });
    await put(root, { 'src/cli.js': 'console.log("b");\n' });
    assert.match(said(await hook('stop', root)), /1 test file\(s\)\) and they failed/, cli);
    await put(root, { 'src/cli.js': 'console.log("a"); // same\nconst more = 1;\n' });
    assert.equal(said(await hook('stop', root)), '', cli);
  }
  // A test that only mentions the path starts nothing.
  const root = await project(t, { ...shop, 'test/names.test.js': 'import test from "node:test";\ntest("n", () => ["src/lonely.js"].length);\n' });
  await put(root, { 'src/price.js': HARMLESS, 'src/lonely.js': 'export const lonely = 2;\n' });
  assert.match(said(await hook('stop', root)), /Not covered by them: src\/lonely\.js \(found no test that imports or starts it\)/);
});

test('which program a test starts: the file it runs, not a path it mentions', async t => {
  const child = 'import { exec, execFile, execFileSync, execSync, fork, spawn } from "node:child_process";\nimport path from "node:path";\nimport { promisify } from "node:util";\n';
  const starts = (body, test = 'test/cli.test.js') => programsStarted(test, `${child}${body}\n`).map(item => item.path);
  for (const body of ['execFileSync(process.execPath, ["src/cli.js", "--help"]);', 'execFileSync("node", ["--no-warnings", "-r", "./setup.js", "src/cli.js"]);', 'const args = ["src/cli.js"]; spawn("node", args);', 'execSync("node src/cli.js --help | head -1");', 'fork(new URL("../src/cli.js", import.meta.url));', 'const run = promisify(execFile); await run("node", [path.join(__dirname, "..", "src", "cli.js")]);',
    'const root = path.resolve(__dirname, ".."); exec(`node ${path.join(root, "src/cli.js")} list`);', 'spawn("node", ["src/cli.js"], { cwd: path.join(__dirname, "..") });', 'spawn("npx", ["tsx", "src/cli.js"]);', 'new Worker(new URL("../src/cli.js", import.meta.url));', 'execFileSync("node", [new URL("../src/cli.js", import.meta.url).pathname]);'])
    assert.deepEqual(starts(body), ['src/cli.js'], body);
  for (const body of ['/^src/.exec("src/cli.js");', 'execFileSync("git", ["add", "x"]); check("src/cli.js");', 'execFileSync("node", ["scripts/lint.js", "src/cli.js"]);', 'execFileSync("cat", ["src/cli.js"]);', 'spawn("node", ["src/cli.js"], { cwd: temporary });', 'const files = { "src/cli.js": "x" }; execSync("node build.js");', 'spawn("node", [name], {});', 'execFileSync("node", ["-e", "1", "src/cli.js"]);'])
    assert.ok(!starts(body).includes('src/cli.js'), body);
  const python = body => programsStarted('tests/test_cli.py', `import subprocess, sys, runpy\n${body}\n`).map(item => item.path);
  assert.ok(python('subprocess.run([sys.executable, "-m", "shop.cli", "list"])').includes('shop/cli.py'));
  assert.ok(python('ROOT = Path(__file__).parent.parent\nsubprocess.run([sys.executable, str(ROOT / "tools" / "cli.py")])').includes('tools/cli.py'));
  assert.deepEqual(python('subprocess.run(["git", "add", "tools/cli.py"])'), []);
  // The built form of a source file counts only when the build runs before the tests.
  const built = { ...shop, 'src/cli.ts': 'console.log("a");\n', 'dist/cli.js': 'console.log("a");\n', 'test/cli.test.js': 'import test from "node:test";\nimport { execFileSync } from "node:child_process";\ntest("runs", () => execFileSync(process.execPath, ["dist/cli.js"]));\n' };
  const root = await project(t, built);
  await put(root, { 'src/cli.ts': 'console.log("b"\n' });
  assert.match(said(await hook('stop', root)), /no mapped tests for src\/cli\.ts/);
});

test('an own test run counts only for the tests in it, and only after a failure', async t => {
  const needs = 'import test from "node:test";\nimport assert from "node:assert";\nimport { existsSync } from "node:fs";\nimport { price } from "../src/price.js";\ntest("p", () => { assert.ok(price(1)); assert.ok(existsSync(".graphward/up"), "ECONNREFUSED"); });\n';
  const passed = { response: { stdout: 'ok 1 - p\n# tests 1\n# pass 1\n# fail 0\n', stderr: '' } };
  const start = async () => {
    const root = await project(t, { ...shop, 'test/price.test.js': needs, 'test/round.test.js': priceTest });
    await hook('user-prompt-submit', root, { prompt: 'go on' });
    await put(root, { 'src/price.js': HARMLESS });
    await edit(root, 'src/price.js');
    return root;
  };
  const runs = async root => (await readRecords(root)).length;
  // It passed while the service was up, then the tests failed: the failure is reported, before and after another test passed.
  const early = await start();
  await put(early, { '.graphward/up': '' });
  await shell(early, 'node --test test/price.test.js', undefined, passed);
  await rm(path.join(early, '.graphward/up'));
  await runVerification(early, { affected: true, affectedOnly: true, provenance: 'agent', affectedDepth: 1, origin: 'early' });
  assert.match(said(await hook('stop', early)), /they failed/);
  await shell(early, 'node --test test/round.test.js', undefined, passed);
  assert.match(said(await hook('stop', early, { stop_hook_active: true })), /NOT VERIFIED/);
  await hook('user-prompt-submit', early, { prompt: 'Rename the parameter in src/price.js' });
  assert.match(said(await hook('stop', early)), /they failed/);
  // A test that passes only in the agent's own environment: tried once more, then no longer in the way.
  const elsewhere = await start();
  assert.match(said(await hook('stop', elsewhere)), /they failed/);
  const answers = [];
  for (let turn = 0; turn < 3; turn++) {
    await shell(elsewhere, 'node --test test/price.test.js', undefined, passed);
    answers.push((await hook('stop', elsewhere, { stop_hook_active: true })).decision ?? 'end');
  }
  assert.deepEqual(answers.slice(1), ['end', 'end']);
  assert.ok(await runs(elsewhere) <= 2, 'run again once');
});

test('a renamed or deleted test file does not keep the others from running', async t => {
  const root = await project(t, shop);
  await put(root, { 'test/pricing.test.js': shop['test/price.test.js'], 'src/price.js': NEW_PRICE });
  await rm(path.join(root, 'test/price.test.js'));
  const failed = said(await hook('stop', root));
  assert.match(failed, /they failed/);
  assert.match(failed, /test\/pricing\.test\.js/);
  const other = await project(t, { ...shop, 'test/cart.test.js': 'import test from "node:test";\nimport { cart } from "../src/cart.js";\ntest("c", () => cart([1]));\n' });
  await rm(path.join(other, 'test/cart.test.js'));
  await put(other, { 'src/price.js': NEW_PRICE });
  assert.match(said(await hook('stop', other)), /1 test file\(s\)\) and they failed/);
});

test('a failure that was fixed outside Git is not repeated once the tests passed', async t => {
  // Like a missing package or a service that was not running: no file Git knows changes.
  const flaky = 'import test from "node:test";\nimport assert from "node:assert";\nimport { existsSync } from "node:fs";\nimport { price } from "../src/price.js";\ntest("p", () => { assert.ok(price(1)); assert.ok(existsSync(".graphward/service-is-up")); });\n';
  for (const extra of [{}, { 'src/lonely.js': 'export const lonely = 2;\n' }]) {
    const root = await project(t, { ...shop, 'test/price.test.js': flaky });
    await hook('user-prompt-submit', root, { prompt: 'go on' });
    await put(root, { 'src/price.js': HARMLESS, ...extra });
    assert.match(said(await hook('stop', root)), /they failed/);
    await put(root, { '.graphward/service-is-up': '' });
    await shell(root, 'node --test test/price.test.js', undefined, { response: { stdout: 'ok 1 - p\n# tests 1\n# pass 1\n# fail 0\n', stderr: '' } });
    const after = await hook('stop', root, { stop_hook_active: true });
    assert.equal(after.decision, undefined);
    assert.doesNotMatch(said(after), /NOT VERIFIED|failed/);
    await hook('user-prompt-submit', root, { prompt: 'thanks, what does cart do?' });
    assert.equal(said(await hook('stop', root)), '');
  }
});

test('a wider failure is said once, and not after the configuration file behind it was corrected', async t => {
  const env = { GRAPHWARD_NO_BACKGROUND_VERIFY: process.env.GRAPHWARD_NO_BACKGROUND_VERIFY, GRAPHWARD_BACKGROUND_VERIFY: process.env.GRAPHWARD_BACKGROUND_VERIFY };
  delete process.env.GRAPHWARD_NO_BACKGROUND_VERIFY; process.env.GRAPHWARD_BACKGROUND_VERIFY = '1';
  t.after(() => { for (const [name, value] of Object.entries(env)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  const cartTest = body => `import test from "node:test";\nimport assert from "node:assert";\nimport { readFileSync } from "node:fs";\nimport { cart } from "../src/cart.js";\n${body}\n`;
  const failedInBackground = async root => { for (let i = 0; i < 150; i++) { const [record] = await readRecords(root); if (record?.origin === 'background' && !(await runningVerification(root))) return record.verdict === 'fail'; await sleep(100); }
    // What there is to see when a background run never reports.
    throw new Error(`no background result: ${JSON.stringify({ running: await runningVerification(root), records: (await readRecords(root)).map(record => [record.origin, record.verdict, record.createdAt]), files: await readdir(path.join(root, '.graphward/.verify')) })}`); };
  await Promise.all([
    ...[{ 'site.css': 'a{}\n' }, { 'README.md': '# x\n' }, undefined].map(async other => { // still said after a commit or an unrelated file
      const root = await project(t, { ...shop, 'test/cart.test.js': cartTest('test("far", () => assert.equal(cart([1])[0], 99));') }, { earlyVerify: 'off' });
      await hook('user-prompt-submit', root, { prompt: 'go on' });
      await put(root, { 'src/price.js': HARMLESS });
      assert.equal(said(await hook('stop', root)), '');
      assert.ok(await failedInBackground(root));
      if (other) await put(root, other); else { git(root, 'add', '-A'); git(root, 'commit', '-qm', 'work'); }
      assert.match(note(await hook('user-prompt-submit', root, { prompt: 'thanks, go on' })), /FAILED on the current code/, Object.keys(other ?? { commit: 1 })[0]);
    }),
    (async () => { // two imports away, a test that failed before the change; one file has no test
      const root = await project(t, { ...shop, 'test/cart.test.js': cartTest('test("old failure", () => assert.equal(cart([1])[0], 99));') }, { earlyVerify: 'off' });
      await hook('user-prompt-submit', root, { prompt: 'go on' });
      await put(root, { 'src/price.js': HARMLESS, 'src/lonely.js': 'export const lonely = 2;\n' });
      assert.match(said(await hook('stop', root)), /1 affected test file passed\. Not covered by them: src\/lonely\.js/);
      assert.ok(await failedInBackground(root));
      assert.match(said(await hook('stop', root)), /the wider affected tests \(2 test file\(s\), .*FAILED on the current code/);
      for (let turn = 0; turn < 2; turn++) assert.equal(said(await hook('stop', root)), '');
    })(),
    (async () => {
      const root = await project(t, { ...shop, 'tsconfig.json': '{"strict":true}\n', 'test/cart.test.js': cartTest('test("strict", () => assert.equal(JSON.parse(readFileSync("tsconfig.json", "utf8")).strict, true));') }, { earlyVerify: 'off' });
      await hook('user-prompt-submit', root, { prompt: 'go on' });
      await put(root, { 'src/price.js': HARMLESS, 'tsconfig.json': '{"strict":false}\n' });
      assert.match(said(await hook('stop', root)), /1 affected test file passed\. Not covered by them: tsconfig\.json/);
      assert.ok(await failedInBackground(root));
      await put(root, { 'tsconfig.json': '{"strict":true,"noEmit":true}\n' });
      assert.doesNotMatch(said(await hook('stop', root)), /FAILED|failed/);
    })(),
  ]);
});

test('a failed lint does not hide which files no test covers', async t => {
  const root = await project(t, { ...shop, 'package.json': JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test test/*.test.js', lint: 'node lint.mjs' } }), 'lint.mjs': 'console.log("src/old.js: 1 problem"); process.exit(1);\n' });
  await put(root, { 'src/price.js': HARMLESS, 'src/lonely.js': 'export const lonely = 2;\n' });
  const text = said(await hook('stop', root));
  assert.match(text, /The affected tests passed, but `npm run lint` failed[\s\S]*Not covered by the tests: src\/lonely\.js/);
  assert.equal(said(await hook('stop', root)), '');
});

test('several processes that find the log full move it aside once', async t => {
  const root = await project(t, shop);
  const state = path.join(root, '.graphward/.hooks-state'), log = path.join(state, 'events.jsonl');
  const code = `import { recordEvent } from ${JSON.stringify(new URL('../dist/hooks/activity.js', import.meta.url).href)};\nfor (let i = 0; i < 20; i++) await recordEvent(${JSON.stringify(root)}, { host: 'x', event: 'stop', decision: 'allow' });`;
  await mkdir(state, { recursive: true });
  for (let round = 0; round < 4; round++) {
    await rm(`${log}.1`, { force: true });
    await writeFile(log, `${JSON.stringify({ old: round, fill: 'x'.repeat(1_100_000) })}\n`);
    await Promise.all([1, 2, 3, 4].map(() => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code])));
    assert.match((await readFile(`${log}.1`, 'utf8')).slice(0, 20), new RegExp(`"old":${round}`));
    assert.equal((await readFile(log, 'utf8') + await readFile(`${log}.1`, 'utf8')).split('\n').filter(line => line.includes('"event":"stop"')).length, 80);
  }
});

test('the event log holds no code, message or file name, and status words the reason', async t => {
  const lint = 'node -e "console.log(\'src/pay.js: const KEY = sk_live_51HxQ\'); process.exit(1)"';
  const root = await project(t, { ...shop, 'package.json': JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test test/*.test.js', lint } }) }, { verifyCommands: ['npm run lint', 'npm test'] });
  await put(root, { 'src/price.js': HARMLESS });
  assert.match(said(await hook('stop', root)), /affected tests passed, but `npm run lint` failed/);
  const activity = await readActivity(root);
  assert.deepEqual([activity.tests.partly, activity.tests.notRun], [1, 0], 'the tests did run');
  const second = await project(t, shop);
  await put(second, { 'src/merger-acme.js': 'export const secret = 1;\n' });
  await hook('stop', second);
  for (const where of [root, second]) assert.doesNotMatch(await readFile(path.join(where, '.graphward/.hooks-state/events.jsonl'), 'utf8'), /sk_live|KEY|acme|npm run|price/);
  assert.match(activityLines(await readActivity(second)).join('\n'), /1 not run[\s\S]*Tests mostly gave no result at the end of a turn\. Latest reason: found no test that imports or starts the changed files\./);
});

test('activity: files not edits, one count per state, the latest reason, only its own format', async t => {
  const root = await project(t, shop);
  const line = (event, facts = {}, extra = {}) => recordEvent(root, { host: 'claude-code', sessionId: 's', event, decision: 'allow', ...facts, ...extra });
  const log = path.join(root, '.graphward/.hooks-state/events.jsonl');
  await mkdir(path.dirname(log), { recursive: true });
  await writeFile(log, `${JSON.stringify({ recordedAt: new Date(Date.now() - 86_400_000).toISOString(), host: 'claude-code', event: 'user-prompt-submit', decision: 'context' })}\n`);
  assert.equal(await readActivity(root), undefined, 'lines of 1.7 say nothing about edits or tests');
  for (const file of ['a', 'a', 'b']) await line('post-tool-use', { edited: [file], ...(file === 'b' ? { shell: true } : {}) });
  for (const sessionId of ['one', 'two', 'three']) await line('stop', { tests: 'pass', on: 'x' }, { sessionId });
  await line('stop', { tests: 'not-run', why: 'timed-out', on: 'y' }); await line('stop', { tests: 'not-run', why: 'no-tests', on: 'z' }); await line('stop', { tests: 'not-run', why: 'runner-missing', on: 'y' });
  await line('stop', { tests: 'timed-out', why: 'timed-out', on: 'w' }); await line('stop', { tests: 'pass', on: 'w' });
  await line('pre-tool-use', {}, { tool: 'AskUserQuestion', decision: 'deny' }); await line('pre-tool-use', { held: 'approval' }, { decision: 'deny' });
  const activity = await readActivity(root);
  assert.deepEqual(activity.edits, { files: 2, throughShell: 1 });
  assert.deepEqual(activity.tests, { passed: 2, partly: 0, failed: 0, timedOut: 0, notRun: 2, lastReason: 'the test program is not installed, or not on the PATH the agent was started with' });
  assert.deepEqual(activity.heldBack, { total: 1, approval: 1, questions: 0 });
  assert.match(activityLines(activity, true).join('\n'), /Set `taskGate` to "off"/);
  assert.doesNotMatch(activityLines(activity).join('\n'), /taskGate/, 'it is off already');
});

test('activity: two hooks at the moment the log is full keep the old one', async t => {
  const root = await project(t, shop), log = path.join(root, '.graphward/.hooks-state/events.jsonl');
  await mkdir(path.dirname(log), { recursive: true });
  await appendFile(log, `${'x'.repeat(EVENT_LOG_MAX_BYTES + 1)}\n`);
  await Promise.all(Array.from({ length: 6 }, () => recordEvent(root, { host: 'claude-code', event: 'stop', decision: 'allow' })));
  assert.ok((await stat(`${log}.1`)).size > EVENT_LOG_MAX_BYTES);
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 6);
});

test('requestSurface: an API that is put on a page is a screen', async t => {
  const root = await project(t, { 'package.json': '{"name":"w","dependencies":{"react":"19","next":"16"}}', 'app/orders/page.tsx': 'export default function Orders() { return null; }\n', 'app/api/orders/route.ts': 'export async function GET() { return Response.json([]); }\n' });
  for (const [request, surface] of [['Add a weather API to the dashboard', 'screen'], ['Add an API to the settings page where users create tokens', 'screen'], ['Add an API to list orders', 'service'], ['Add a public API with token auth', 'service']])
    assert.equal(await requestSurface(root, request, ['app/orders/page.tsx']), surface, request);
});

test('requestSurface: ambiguous words need a project that fits them', async t => {
  const root = await project(t, {
    'web/package.json': '{"dependencies":{"react":"19"}}', 'web/src/Orders.tsx': 'export const Orders = () => null;\n', 'lib/pyproject.toml': '[project]\nname = "l"\n', 'lib/l.py': 'x = 1\n',
    'tool/pyproject.toml': '[project]\ndependencies = []\n[project.scripts]\nt = "t:main"\n', 'tool/t.py': 'x = 1\n', 'click/pyproject.toml': '[project]\n', 'click/c.py': 'import click\n',
    'api/requirements.txt': 'fastapi\n', 'api/main.py': '@app.get("/a")\ndef a(): ...\n',
    'droid/app/build.gradle.kts': 'plugins { id("com.android.application") }\n', 'droid/app/src/main/java/shop/OrdersScreen.kt': '@Composable\nfun OrdersScreen() {}\n', 'droid/app/src/main/java/shop/Repo.kt': 'class Repo\n',
  });
  const web = ['web/src/Orders.tsx'];
  for (const [request, files, expected] of [
    ['Let staff flag suspicious orders', web, 'screen'], ['Open the search with Command+K', web, 'screen'], ['Support voice commands in the player', web, 'screen'], ['Show `order total` next to each row', web, 'screen'],
    ['Use --accent for the selected row', web, 'screen'], ['Let staff flag suspicious orders', ['api/main.py'], 'service'],
    ['Add an endpoint that returns the numbers for the dashboard', web, 'service'], ['GET /reports should feed the admin page', web, 'service'], ['Add a page that lists the webhooks', web, 'screen'],
    ['Add support for parsing the rest of the header fields', ['lib/l.py'], 'library'], ['Add a REST interface for orders', ['lib/l.py'], 'service'],
    ['Add a way to print the report as a page per customer', ['tool/t.py'], 'command'], ['Fill in the form letter from the template', ['click/c.py'], 'command'], ['Retry failed API calls', ['tool/t.py'], 'command'],
    ['Let customers delete an order', ['droid/app/src/main/java/shop/OrdersScreen.kt'], 'screen'], ['Let customers delete an order', ['droid/app/src/main/java/shop/Repo.kt'], 'screen'],
    ['Add a --json flag', web, 'command'], ['Add a `shop sync` command', web, 'command'], ['Add a verbose flag', ['lib/l.py'], 'command'],
  ]) assert.equal(await requestSurface(root, request, files), expected, request);
});

test('questions about deleting, paging and repeating come only where the request is about them', async t => {
  const root = await project(t, { 'package.json': '{"dependencies":{"react":"19"}}', 'src/App.tsx': 'export const App = () => null;\n' });
  const ask = async request => (await contractQuestions(root, request, ['src/App.tsx'], { always: true })).map(({ question }) => question).join('\n');
  assert.doesNotMatch(await ask('Let users reorder the cards with drag and drop'), /undone/);
  assert.doesNotMatch(await ask('Add a drop-down for the country on the address page'), /undone/);
  assert.doesNotMatch(await ask('Add a button to log out on the account page'), /In what order/);
  assert.doesNotMatch(await ask('Show the total price on the cart page'), /In what order/);
  assert.doesNotMatch(await ask('Add an endpoint that returns the latest order'), /arrives twice/);
  assert.match(await ask('Let users delete a card on the board page'), /undone/);
  assert.match(await ask('Show the recent invoices on the account page'), /In what order/);
  assert.match(await ask('Add an endpoint to place an order'), /arrives twice/);
});
