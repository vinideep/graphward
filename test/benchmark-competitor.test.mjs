/**
 * Competitor arms (cmp-<name>) in the A/B and spec harnesses: plain Claude Code plus another
 * context tool, set up from a JSON file. Only the setup is tested here; no agent runs.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyArm, competitorSetup } from '../benchmark/ab-2026-11/run.mjs';

test('a competitor arm removes GraphWard and installs the other tool', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'gw-cmp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'competitors.json');
  const project = path.join(dir, 'project');
  await mkdir(path.join(project, '.graphward'), { recursive: true });
  await mkdir(path.join(project, '.claude'), { recursive: true });
  await writeFile(path.join(project, 'CLAUDE.md'), '# GraphWard\n');
  await writeFile(path.join(project, '.mcp.json'), JSON.stringify({ mcpServers: { graphward: { command: 'node' } } }));
  await writeFile(path.join(project, '.claude/settings.json'), JSON.stringify({ hooks: { Stop: [] } }));
  await writeFile(file, JSON.stringify({
    tool: {
      _source: 'ignored',
      mcpServers: { tool: { command: 'tool-mcp', args: ['--project', '{dir}'], env: { KEY: '${TOOL_KEY}' } } },
      settings: { enabledPlugins: { 'lsp@market': true } },
      claudeMd: 'Index {dir} first.\n',
      setup: ['echo indexed > {dir}/.tool-index'],
    },
  }));
  process.env.AB_COMPETITORS = file;
  t.after(() => { delete process.env.AB_COMPETITORS; });

  const mcpPath = applyArm(project, 'cmp-tool');
  await assert.rejects(access(path.join(project, '.graphward')), 'GraphWard files are gone');
  const mcp = JSON.parse(await readFile(mcpPath, 'utf8'));
  assert.deepEqual(Object.keys(mcp.mcpServers), ['tool'], 'only the competitor server');
  assert.deepEqual(mcp.mcpServers.tool.args, ['--project', project], '{dir} is the run project');
  assert.equal(mcp.mcpServers.tool.env.KEY, '${TOOL_KEY}', 'secrets stay as variables for Claude Code to expand');
  assert.deepEqual(JSON.parse(await readFile(path.join(project, '.claude/settings.json'), 'utf8')), { enabledPlugins: { 'lsp@market': true } }, 'GraphWard hooks removed, plugin enabled');
  assert.equal(await readFile(path.join(project, 'CLAUDE.md'), 'utf8'), `Index ${project} first.\n`);

  assert.equal(typeof competitorSetup(project, 'cmp-tool'), 'number');
  assert.equal((await readFile(path.join(project, '.tool-index'), 'utf8')).trim(), 'indexed', 'setup ran in the project');
  assert.throws(() => applyArm(project, 'cmp-missing'), /no entry "missing"/);
});
