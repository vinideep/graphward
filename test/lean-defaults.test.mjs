/**
 * Lighter, faster defaults: a core MCP tool list (every tool still callable), cached CCE search
 * per index generation, and background semantic indexing during setup of large projects.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mcpServerRegistration } from '../dist/mcp/index.js';
import { CORE_MCP_TOOLS, LEAN_MCP_TOOLS, advertisedTools, mcpToolProfile } from '../dist/mcp/tool-profile.js';
import { searchCodeContext } from '../dist/providers/cce.js';
import { computeProviderSourceSnapshot, toCanonicalPath } from '../dist/providers/workspace.js';
import { BACKGROUND_INDEX_ABOVE_FILES } from '../dist/cli/setup-flow.js';

const temp = async (t, prefix = 'gw-lean-') => { const root = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix))); t.after(() => rm(root, { recursive: true, force: true })); return root; };

test('the tool profile defaults to lean, core under a task gate, and honours config and environment', () => {
  assert.equal(mcpToolProfile(undefined, {}), 'lean');
  assert.equal(mcpToolProfile({ hooks: { taskGate: 'off' } }, {}), 'lean');
  assert.equal(mcpToolProfile({ hooks: { taskGate: 'confirm' } }, {}), 'core');
  assert.equal(mcpToolProfile({ mcp: { tools: 'core' } }, {}), 'core');
  assert.ok(!LEAN_MCP_TOOLS.includes('propose_task_contract') && LEAN_MCP_TOOLS.includes('find_symbol'));
  assert.equal(mcpToolProfile({ mcp: { tools: 'all' } }, {}), 'all');
  assert.equal(mcpToolProfile({ mcp: { tools: 'all' } }, { GRAPHWARD_MCP_TOOLS: 'core' }), 'core');
  assert.equal(mcpToolProfile({}, { GRAPHWARD_MCP_TOOLS: 'ALL' }), 'all');
  const tools = [{ name: 'get_engineering_context' }, { name: 'slice_graph' }];
  assert.deepEqual(advertisedTools(tools, 'core').map(tool => tool.name), ['get_engineering_context']);
  assert.equal(advertisedTools(tools, 'all').length, 2);
});

async function connect(root) {
  const registration = JSON.parse(mcpServerRegistration(root)).mcpServers.graphward;
  const client = new Client({ name: 'lean-client', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ ...registration, stderr: 'pipe' }));
  return client;
}

test('the MCP server lists the core tools by default, all with mcp.tools=all, and hidden tools still answer', { timeout: 60_000 }, async t => {
  const root = await temp(t);
  await mkdir(path.join(root, '.graphward/knowledge-base'), { recursive: true });
  let client = await connect(root);
  try {
    const names = (await client.listTools()).tools.map(tool => tool.name).sort();
    assert.deepEqual(names, [...LEAN_MCP_TOOLS].sort());
    const hidden = await client.callTool({ name: 'get_aidlc_state', arguments: { root } });
    assert.ok(!hidden.isError);
    const unlisted = await client.callTool({ name: 'host_support_status', arguments: { root } });
    assert.ok(!unlisted.isError, 'an unlisted tool still runs when called by name');
  } finally { await client.close(); }

  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ schemaVersion: 1, mcp: { tools: 'all' } }));
  client = await connect(root);
  try {
    const all = (await client.listTools()).tools;
    assert.ok(all.length > CORE_MCP_TOOLS.length);
    assert.ok(all.some(tool => tool.name === 'slice_graph'));
  } finally { await client.close(); }
});

const digest = value => createHash('sha256').update(value).digest('hex');

async function indexedFixture(t) {
  const root = await temp(t, 'gw-lean-cce-');
  const provider = path.join(root, '.graphward', 'providers');
  const content = 'export function authenticate(token: string) {\n  return token.length > 0;\n}\n';
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(provider, 'cce', 'project', 'workspace', 'src'), { recursive: true });
  await mkdir(path.join(provider, 'cce', 'project', 'storage'), { recursive: true });
  await writeFile(path.join(root, 'src', 'auth.ts'), content);
  await writeFile(path.join(provider, 'cce', 'project', 'workspace', 'src', 'auth.ts'), content);
  const snapshot = await computeProviderSourceSnapshot(root);
  await writeFile(path.join(provider, 'cce', 'run.json'), JSON.stringify({
    schemaVersion: 1, projectRoot: toCanonicalPath(root), provider: 'cce', providerVersion: '0.4.25',
    generatedAt: new Date().toISOString(), workspaceHash: snapshot.workspaceHash,
    sourceHashes: { 'src/auth.ts': digest(content) },
    indexedPath: path.join(provider, 'cce', 'project', 'workspace'), storagePath: path.join(provider, 'cce', 'project', 'storage'),
  }));
  return { root, content };
}

test('a repeated CCE query against the same index reuses the cached result and still verifies the file', async t => {
  const { root } = await indexedFixture(t);
  const searches = [];
  const runner = async request => {
    if (request.args?.[0] === '--version') { await mkdir(path.dirname(request.command), { recursive: true }); await writeFile(request.command, 'pinned cce test binary'); return { command: request.command, args: request.args, exitCode: 0, stdout: 'cce 0.4.25', stderr: '', timedOut: false }; }
    if (request.args?.[0] === 'search') { searches.push(request.args); return { command: request.command, args: request.args, exitCode: 0, stdout: '1. src/auth.ts:1-3\n', stderr: '', timedOut: false }; }
    return { command: request.command, args: request.args ?? [], exitCode: 1, stdout: '', stderr: 'unexpected', timedOut: false };
  };
  const options = { runner, providerHome: path.join(root, 'provider-home'), cache: true };
  const query = `authenticate token ${Date.now()}`;
  const first = await searchCodeContext(root, query, ['src'], { ...options, topK: 5 });
  const second = await searchCodeContext(root, query, ['src'], { ...options, topK: 10 });
  assert.equal(searches.length, 1, 'the narrow and the expanded search share one CCE process');
  assert.equal(first.provider, 'cce');
  assert.equal(second.provider, 'cce');
  assert.equal(second.invocation.cached, true);
  assert.equal(second.chunks[0].path, 'src/auth.ts');

  // An edit after indexing makes the cached hit stale; it is rejected like a live one would be.
  await writeFile(path.join(root, 'src', 'auth.ts'), 'export const authenticate = () => false;\n');
  const edited = await searchCodeContext(root, query, ['src'], { ...options, topK: 5 });
  assert.equal(searches.length, 1);
  assert.ok(edited.chunks.every(chunk => chunk.provider === 'native'), 'stale cached hits are not served as CCE evidence');
});

test('setup indexes large projects in the background', () => {
  assert.ok(BACKGROUND_INDEX_ABOVE_FILES >= 100 && BACKGROUND_INDEX_ABOVE_FILES <= 2000);
});

test('installs only the core workflows and no agents unless the project sets aidlc on', async t => {
  const { renderAdapters, installSurface } = await import('../dist/adapters/index.js');
  const { CORE_WORKFLOW_NAMES, WORKFLOW_NAMES, AGENT_NAMES } = await import('../dist/templates.js');
  assert.deepEqual(installSurface({}).agents, []);
  assert.deepEqual(installSurface({ aidlc: true }).workflows, WORKFLOW_NAMES);
  const root = await temp(t);
  await mkdir(path.join(root, '.graphward'));
  const paths = async () => new Set((await renderAdapters(['claude-code', 'codex'], root)).map(file => file.path));
  const core = await paths();
  for (const name of CORE_WORKFLOW_NAMES) assert.ok(core.has(`.claude/skills/${name}/SKILL.md`), name);
  // The skill of the same name is the slash command: one file for it, not two.
  assert.ok(![...core].some(file => file.startsWith('.claude/commands/')));
  assert.ok(!core.has('.claude/skills/tdd/SKILL.md'));
  assert.ok(![...core].some(file => file.startsWith('.claude/agents/') || file.startsWith('.codex/agents/engineering-')));
  // Internal engines stay in the package: `graphward skill <name>` prints the one a workflow names.
  assert.ok(![...core].some(file => /-engine\/|\/engines\/|SKILLS-INDEX|WORKFLOW-ROUTING|SKILL-BRIEF/.test(file)));
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ aidlc: 'on' }));
  const full = await paths();
  for (const name of WORKFLOW_NAMES) assert.ok(full.has(`.claude/commands/${name}.md`), name);
  assert.ok(full.has('.claude/skills/impact-analysis-engine/SKILL.md') && full.has('.graphward/engines/impact-analysis-engine/SKILL.md'));
  for (const name of AGENT_NAMES) assert.ok(full.has(`.claude/agents/${name}.md`), name);
});

test('every internal skill a default workflow names can be read, and nothing points at a missing file', async t => {
  const { renderAdapters, engineList, engineText } = await import('../dist/adapters/index.js');
  const { SKILL_NAMES } = await import('../dist/templates.js');
  const { IDE_IDS } = await import('../dist/types.js');
  const root = await temp(t);
  const files = await renderAdapters(IDE_IDS, root);
  for (const file of files) assert.doesNotMatch(file.content, /SKILLS-INDEX|WORKFLOW-ROUTING|SKILL-BRIEF|\.graphward\/engines|engines live in/, file.path);
  const claude = files.filter(file => /^\.claude\/skills\//.test(file.path));
  assert.equal(claude.length, 6);
  for (const file of claude) {
    assert.match(file.content, /skill <name>` prints one/);
    assert.doesNotMatch(file.content, /npx graphward/, 'the command runs as written');
  }
  const input = claude.find(file => file.path.includes('/analyze-impact/')).content;
  assert.match(input, /^---\n[\s\S]*?argument-hint: [\s\S]*?\n---\n/);
  assert.match(input, /\$ARGUMENTS/);
  for (const name of SKILL_NAMES) {
    assert.match(engineList(), new RegExp(`^${name} `, 'm'));
    const text = await engineText(root, name);
    assert.ok(text.startsWith('# '), name);
  }
  assert.match(await engineText(root, 'tdd'), /^# /, 'a workflow that is not installed can be read too');
  assert.equal(await engineText(root, '../package'), undefined);
});

test('a fresh setup writes the recommended config, not the bare migration default', async t => {
  const { runSetup } = await import('../dist/orchestrators/setup.js');
  const { migrateGwConfig } = await import('../dist/config/index.js');
  const { readFile } = await import('node:fs/promises');
  const root = await temp(t, 'gw-fresh-setup-');
  await writeFile(path.join(root, 'package.json'), '{"name":"fresh","type":"module"}\n');
  // Nothing to migrate yet: migration must not create the file (it ran before the installer's seed).
  assert.equal((await migrateGwConfig(root)).changed, false);
  await runSetup(root, { ides: ['claude-code'], deferIntelligenceBuild: true });
  const config = JSON.parse(await readFile(path.join(root, '.graphward/gw.config.json'), 'utf8'));
  assert.equal(config.instructions, 'lean');
  assert.equal(config.hooks.taskGate, 'off');
  assert.equal(config.hooks.verifyScope, 'affected');
  assert.equal(config.hooks.stopVerify, 'auto');
  assert.equal(config.hooks.promptContext, 'auto');
});

test('adapters that do not seed a config still get the recommended one', async t => {
  const { runSetup } = await import('../dist/orchestrators/setup.js');
  const { readFile } = await import('node:fs/promises');
  for (const ide of ['generic', 'github-copilot', 'gemini-cli']) {
    const root = await temp(t, `gw-fresh-${ide}-`);
    await runSetup(root, { ides: [ide], deferIntelligenceBuild: true });
    const config = JSON.parse(await readFile(path.join(root, '.graphward/gw.config.json'), 'utf8'));
    assert.equal(config.hooks.taskGate, 'off', ide);
    assert.equal(config.hooks.stopVerify, 'auto', ide);
  }
});
