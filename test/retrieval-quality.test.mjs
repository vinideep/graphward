/**
 * Retrieval quality and prompt context packs. The 2026-11 benchmark found GraphWard's context
 * retrieval returned the wrong files: CCE was discarded whenever any file had changed since
 * indexing (every dirty working tree), and the lexical fallback ranked a path containing "fix"
 * or a JSON schema above the implementation. Agents (rightly) ignored it and grepped.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { nativeScopedSearch, searchCodeContext } from '../dist/providers/cce.js';
import { computeProviderSourceSnapshot, toCanonicalPath } from '../dist/providers/workspace.js';
import { buildPromptContext, wantsPromptContext } from '../dist/context/prompt-context.js';
import { defaultConfigFile } from '../dist/hooks/index.js';

const digest = value => createHash('sha256').update(value).digest('hex');
async function tree(t, files) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'gw-retrieval-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, rel)), { recursive: true }); await writeFile(path.join(root, rel), content); }
  return root;
}

const noisyRepo = {
  'src/fix_tools.ts': Array.from({ length: 30 }, (_, i) => `export const fix${i} = "fix the cause of the bug report";`).join('\n') + '\n',
  'schemas/report.schema.json': JSON.stringify({ title: 'drift decision report', description: 'freshness report decision for documents' }, null, 2),
  'src/freshness.ts': ['export function computeDriftDecision(scores: number[]) {', '  // uncited documents must not block implementation', '  return scores.length ? "Proceed" : "Block implementation";', '}', ''].join('\n'),
  'test/freshness.test.mjs': 'import { computeDriftDecision } from "../src/freshness.js";\n// freshness drift decision test\n',
  'src/other.ts': 'export const unrelated = 1;\n',
};

test('lexical ranking puts the implementation above path noise, data files and tests', async t => {
  const root = await tree(t, noisyRepo);
  const hits = await nativeScopedSearch(root, 'Bug report: freshness reports the drift decision "Block implementation" for uncited documents. Find the cause and fix it.', [], 3);
  assert.equal(hits[0].path, 'src/freshness.ts', JSON.stringify(hits.map(h => [h.path, h.score])));
  assert.ok(!hits.slice(0, 2).some(h => h.path === 'src/fix_tools.ts'), 'a path fragment matching "fix" must not dominate');
});

test('prose that restates the request (long instruction strings, quoted fixtures) ranks below the code', async t => {
  // 2026-12 benchmark: for "add a --fail-on-stale flag to the freshness command" the pack listed a
  // long instruction string and test fixtures that quoted similar requests, not src/freshness.
  const request = 'Add a --fail-on-stale flag to the `gw freshness` CLI command. When the flag is given and the drift decision is anything other than "Proceed", exit with status code 2.';
  const root = await tree(t, {
    'src/freshness.ts': ['export interface FreshnessReport {', '  driftDecision: "Proceed" | "Block implementation";', '}', 'export function computeFreshness(threshold: number): FreshnessReport {', '  return { driftDecision: threshold > 0 ? "Proceed" : "Block implementation" };', '}', ''].join('\n'),
    'src/cli.ts': ['import { computeFreshness } from "./freshness.js";', 'export function freshnessCommand(args: string[]) {', '  const report = computeFreshness(Number(args[0] ?? 70));', '  console.log(report.driftDecision);', '}', ''].join('\n'),
    'src/instructions.ts': `export const text = ${JSON.stringify(`Before any edit, check the freshness command output: when the drift decision is anything other than Proceed, stop. ${'Flags such as --fail-on-stale change the exit status code of the CLI command; document every flag in the help text. '.repeat(8)}`)};\n`,
    'test/triage.test.mjs': [
      "const ask = prompt => triage(prompt);",
      "assert.match(ask('Add a --fail-on-stale flag to the freshness command so it exits with status code 2'), /direct/);",
      "assert.match(ask('Add a --fail-on-stale flag to the gw freshness CLI command when the drift decision is not Proceed'), /direct/);",
      "assert.match(ask('Make the freshness drift decision better'), /underspecified/);",
      '',
    ].join('\n'),
  });
  const hits = await nativeScopedSearch(root, request, [], 4);
  const order = hits.map(h => h.path);
  assert.ok(order.indexOf('src/freshness.ts') !== -1 && order.indexOf('src/freshness.ts') < 2, JSON.stringify(hits.map(h => [h.path, h.score])));
  for (const noise of ['src/instructions.ts', 'test/triage.test.mjs']) {
    if (order.includes(noise)) assert.ok(order.indexOf(noise) > order.indexOf('src/freshness.ts'), `${noise} outranked the implementation: ${JSON.stringify(hits.map(h => [h.path, h.score]))}`);
  }
});

test('requests made only of generic words return nothing rather than noise', async t => {
  const root = await tree(t, noisyRepo);
  assert.deepEqual(await nativeScopedSearch(root, 'please fix the bug and make sure it works', [], 3), []);
});

async function indexed(t) {
  const indexedContent = 'export function authenticate(token: string) {\n  return token.length > 0;\n}\n';
  const root = await tree(t, { 'src/auth.ts': indexedContent, 'src/session.ts': 'export function refreshSession(token: string) { return authenticate(token); }\n' });
  const provider = path.join(root, '.graphward/providers/cce/project');
  await mkdir(path.join(provider, 'storage'), { recursive: true });
  const snapshot = await computeProviderSourceSnapshot(root);
  await writeFile(path.join(root, '.graphward/providers/cce/run.json'), JSON.stringify({
    schemaVersion: 1, projectRoot: toCanonicalPath(root), provider: 'cce', providerVersion: '0.4.25', generatedAt: new Date().toISOString(),
    workspaceHash: snapshot.workspaceHash, sourceHashes: snapshot.sourceHashes, indexedPath: path.join(provider, 'workspace'), storagePath: path.join(provider, 'storage'),
  }));
  return root;
}
const cceRunner = stdout => async request => request.args?.[0] === '--version'
  ? { command: request.command, args: request.args, exitCode: 0, stdout: 'cce 0.4.25', stderr: '', timedOut: false }
  : { command: request.command, args: request.args ?? [], exitCode: 0, stdout, stderr: '', timedOut: false };

test('a working tree with unrelated changes still gets CCE results for unchanged files', async t => {
  const root = await indexed(t);
  await writeFile(path.join(root, 'src/session.ts'), 'export function refreshSession(token: string) { return token; }\n'); // dirty, but not the hit
  const result = await searchCodeContext(root, 'authenticate token', ['src'], { runner: cceRunner('1. src/auth.ts:1\n'), providerHome: path.join(root, 'home') });
  assert.equal(result.provider, 'cce', result.message);
  assert.equal(result.fallbackUsed, false);
  assert.ok(result.chunks.some(chunk => chunk.path === 'src/auth.ts' && chunk.provider === 'cce'));
  assert.match(result.message, /changed since indexing are searched natively/);
});

test('a hit whose file changed since indexing is still rejected', async t => {
  const root = await indexed(t);
  await writeFile(path.join(root, 'src/auth.ts'), 'export const authenticate = () => true;\n');
  const result = await searchCodeContext(root, 'authenticate', ['src'], { runner: cceRunner('1. src/auth.ts:1\n'), providerHome: path.join(root, 'home') });
  assert.ok(result.chunks.every(chunk => !(chunk.path === 'src/auth.ts' && chunk.provider === 'cce')), 'stale CCE span must not be served');
});

test('a hub file\'s many tests list the one named after the request first', async t => {
  const root = await tree(t, noisyRepo);
  await mkdir(path.join(root, '.graphward/graph'), { recursive: true });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' } }));
  const others = Array.from({ length: 12 }, (_, i) => `test/a${String(i).padStart(2, '0')}-other.test.mjs`);
  const all = [...others, 'test/freshness.test.mjs'];
  await writeFile(path.join(root, '.graphward/graph/dependency-graph.json'), JSON.stringify({
    nodes: [{ id: 'module:src/freshness', path: 'src/freshness.ts' }, ...all.map(file => ({ id: `module:${file}`, path: file }))],
    edges: all.map(file => ({ from: `module:${file}`, to: 'module:src/freshness', relation: 'imports' })),
  }));
  const pack = await buildPromptContext(root, 'Uncited documents make the freshness drift decision "Block implementation"; fix it', { budgetTokens: 400 });
  assert.match(pack.text, /Tests importing these files: test\/freshness\.test\.mjs, test\/a00-other/, pack.text);
});

test('the prompt pack is pointers within budget, with graph-linked tests', async t => {
  const root = await tree(t, noisyRepo);
  await mkdir(path.join(root, '.graphward/graph'), { recursive: true });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' } }));
  await writeFile(path.join(root, '.graphward/graph/dependency-graph.json'), JSON.stringify({
    nodes: [{ id: 'module:src/freshness', path: 'src/freshness.ts' }, { id: 'module:test/freshness.test', path: 'test/freshness.test.mjs' }],
    edges: [{ from: 'module:test/freshness.test', to: 'module:src/freshness', relation: 'imports' }],
  }));
  const pack = await buildPromptContext(root, 'Uncited documents make the freshness drift decision "Block implementation"; fix it', { budgetTokens: 200 });
  assert.ok(pack.tokens <= 200, `pack used ${pack.tokens} tokens`);
  assert.match(pack.text, /src\/freshness\.ts:\d+-\d+ — export function computeDriftDecision/);
  assert.match(pack.text, /Tests importing these files: test\/freshness\.test\.mjs/);
  assert.ok(!/return scores\.length/.test(pack.text), 'pointers, not span bodies');
});

test('packs are skipped for approvals, acknowledgements and planning prompts; seeded for new installs', () => {
  assert.equal(wantsPromptContext('ok'), false);
  assert.equal(wantsPromptContext(`Approve GraphWard task ${'a'.repeat(36)} revision 1 ${'b'.repeat(64)}`), false);
  assert.equal(wantsPromptContext('Plan the migration of the storage layer to SQLite'), false);
  assert.equal(wantsPromptContext('Fix the drift decision for uncited documents in freshness'), true);
  assert.equal(JSON.parse(defaultConfigFile()).hooks.promptContext, 'auto');
});

test('an aborted (slow) CCE search falls back to native results instead of failing', async t => {
  const root = await indexed(t);
  const slow = async request => {
    if (request.args?.[0] === '--version') return { command: request.command, args: request.args, exitCode: 0, stdout: 'cce 0.4.25', stderr: '', timedOut: false };
    await new Promise(resolve => { if (request.signal?.aborted) resolve(); else request.signal?.addEventListener('abort', resolve, { once: true }); setTimeout(resolve, 5000); });
    return { command: request.command, args: request.args ?? [], exitCode: request.signal?.aborted ? 130 : 0, stdout: '', stderr: 'cancelled', timedOut: false };
  };
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const started = Date.now();
  const result = await searchCodeContext(root, 'authenticate token', ['src'], { runner: slow, providerHome: path.join(root, 'home'), signal: controller.signal });
  assert.ok(Date.now() - started < 3000, 'abort is honoured promptly');
  assert.equal(result.provider, 'native');
  assert.ok(result.chunks.some(chunk => chunk.path === 'src/auth.ts'));
});

test('retrieval queries drop answer templates and process boilerplate, keeping the subject', async () => {
  const { retrievalQuery } = await import('../dist/context/prompt-context.js');
  const prompt = `When a user queues a new strategy research run, which backend function handles it? Do not modify any files.

End your reply with a single line in exactly this format (no code fence):
ANSWER_JSON: {"frontendFile": "frontend/...", "status": 0}`;
  assert.equal(retrievalQuery(prompt), 'When a user queues a new strategy research run, which backend function handles it?');
  assert.equal(retrievalQuery('Fix the crash in parseConfig. Make sure the project builds and the tests pass.'), 'Fix the crash in parseConfig.');
  assert.equal(retrievalQuery('Do not modify any files.'), 'Do not modify any files.', 'too little left: the whole prompt is used');
});

test('the pack pins the symbols and files the prompt names, and ranks a module named in the request (TKT-036)', async t => {
  const filler = Array.from({ length: 40 }, (_, i) => `export const helper${i} = (value: number) => value + ${i};`).join('\n');
  const root = await tree(t, {
    '.graphward/gw.config.json': JSON.stringify({ providers: { policy: 'native' } }),
    'src/search/rank.ts': `${filler}\nexport function scopedSearch(query: string) {\n  return query.split(" ");\n}\n`,
    'src/ui/speedometer.ts': 'export const speed = (faster: boolean) => (faster ? "faster" : "slow"); // speed up, faster\n',
    'src/freshness/index.ts': 'export interface FreshnessReport { stale: string[] }\nexport function computeFreshness(): FreshnessReport { return { stale: [] }; }\n',
    'src/cli/app.ts': `${filler}\nexport function printActions(actions: string[]) { console.log(actions.join("\\n")); }\n${filler.replace(/helper/g, 'other')}\nexport async function runAudit(area: string) {\n  const findings = await scan(area); // audit findings\n  return findings;\n}\n`,
  });
  await mkdir(path.join(root, '.graphward/graph'), { recursive: true });
  await writeFile(path.join(root, '.graphward/graph/dependency-graph.json'), JSON.stringify({ nodes: [
    { id: 'symbol:src/search/rank#scopedSearch', kind: 'symbol', label: 'scopedSearch', path: 'src/search/rank', metadata: { line: 41, sourcePath: 'src/search/rank.ts' } },
  ], edges: [] }));
  const lines = pack => pack.text.split('\n').filter(line => line.startsWith('- '));

  const symbol = await buildPromptContext(root, 'Fix the off-by-one in scopedSearch when the query is empty');
  assert.match(lines(symbol)[0], /^- src\/search\/rank\.ts:41-\d+ — export function scopedSearch.*\(named in the request\)$/);

  const file = await buildPromptContext(root, 'In src/cli/app.ts make `gw audit` print the findings count to stderr');
  assert.match(lines(file)[0], /^- src\/cli\/app\.ts:\d+-\d+ — .*\(named in the request\)$/);
  assert.match(file.text, /runAudit|audit findings/, 'the quoted command picks the span inside the named file');

  const module = await buildPromptContext(root, 'Speed up the freshness report on big repos');
  assert.match(lines(module)[0], /src\/freshness\/index\.ts/, 'the module the request names outranks words like "speed"');
});
