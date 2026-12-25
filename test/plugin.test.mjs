/** GraphWard as a Claude Code plugin: the npm package is the plugin (src/plugin, scripts/build-plugin.mjs). */
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(pkg, 'dist/cli/index.js');
const json = file => JSON.parse(readFileSync(path.join(pkg, file), 'utf8'));
const base = { ...process.env, NO_COLOR: '1', CI: '', GRAPHWARD_NO_HOOK_DAEMON: '1' };
const asPlugin = root => ({ ...base, CLAUDE_PLUGIN_ROOT: pkg, CLAUDE_PROJECT_DIR: root });

async function project(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-plugin-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'package.json'), '{"name":"demo","type":"module"}');
  await writeFile(path.join(root, 'src/price.js'), 'export function price(n) { return n * 2; }\n');
  await writeFile(path.join(root, 'src/total.js'), 'import { price } from "./price.js";\nexport function total(n) { return price(n); }\n');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, encoding: 'utf8' });
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'start');
  return { root, added: () => git('ls-files', '--others', '--exclude-standard').trim().split('\n').filter(Boolean) };
}
let sessions = 0;
const gw = (root, ...args) => spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', env: base });
const hook = (root, env = asPlugin(root), cwd = root) => {
  const input = JSON.stringify({ cwd, session_id: `s${++sessions}`, hook_event_name: 'UserPromptSubmit', prompt: 'fix the bug in src/price.js where price returns the wrong number' });
  const result = spawnSync(process.execPath, [cli, 'hook', 'user-prompt-submit', '--host', 'claude-code'], { cwd, input, encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};
async function tools(root) {
  const client = new Client({ name: 't', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(pkg, 'dist/mcp/cli.js')], cwd: tmpdir(), env: asPlugin(root) }));
  try { return (await client.listTools()).tools.length; } finally { await client.close(); }
}

test('the package holds a plugin with this version, the hooks of a normal install and no path of this machine', () => {
  const manifest = json('.claude-plugin/plugin.json');
  assert.equal(manifest.version, json('package.json').version);
  assert.deepEqual(Object.keys(manifest.hooks).sort(), ['PostToolUse', 'PreToolUse', 'SessionStart', 'Stop', 'SubagentStart', 'UserPromptSubmit']);
  for (const groups of Object.values(manifest.hooks)) for (const { hooks } of groups) for (const { command } of hooks)
    assert.match(command, /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/dist\/cli\/index\.js" hook [a-z-]+ --host claude-code$/);
  const skills = readdirSync(path.join(pkg, 'plugin/skills'));
  assert.ok(skills.includes('setup') && skills.includes('graphward'));
  for (const text of [JSON.stringify(manifest), ...skills.map(name => readFileSync(path.join(pkg, 'plugin/skills', name, 'SKILL.md'), 'utf8'))]) {
    assert.ok(!text.includes(pkg) && !text.includes(process.execPath));
    assert.doesNotMatch(text, /npx (?:graphward|gw)\b/);
  }
  const { files, scripts } = json('package.json');
  for (const file of ['.claude-plugin', 'plugin', 'npm-shrinkwrap.json']) assert.ok(files.includes(file), `${file} is published`);
  assert.match(scripts.prepack, /shrinkwrap/);
  assert.equal(json('.claude-plugin/marketplace.json').plugins[0].source.package, 'graphward');
});

test('in a project that is not set up the plugin says nothing, offers no tools and writes nothing', async t => {
  const { root, added } = await project(t);
  assert.equal(hook(root), '');
  assert.equal(await tools(root), 0);
  assert.deepEqual(added(), []);
});

test('--plugin keeps the hooks, skills and MCP server out of the project, and the plugin then works', async t => {
  const { root, added } = await project(t);
  const setup = gw(root, '--yes', '--plugin');
  assert.equal(setup.status, 0, setup.stdout + setup.stderr);
  assert.match(setup.stdout, /\/reload-plugins/);
  const files = ['.graphward/.gitignore', '.graphward/gw.config.json', '.graphward/install-manifest.json', 'CLAUDE.md'];
  assert.deepEqual(added().sort(), files);
  assert.match(hook(root), /src\/price\.js/);
  assert.match(hook(root, asPlugin(root), path.join(root, 'src')), /src\/price\.js/, 'also from a subfolder');
  assert.ok(await tools(root) > 5);
  assert.match(gw(root, 'status').stdout, /All good/);
  assert.equal(gw(root, 'update').status, 0);
  assert.deepEqual(added().sort(), files, 'an update adds nothing');
});

test('the plugin leaves a project to its own hooks and MCP server, unless they are another machine\'s', async t => {
  const { root, added } = await project(t);
  assert.equal(gw(root, '--yes', '--ide', 'claude-code').status, 0);
  assert.equal(hook(root), '', 'no second note');
  assert.equal(await tools(root), 0, 'no second set of tools');
  assert.match(hook(root, base), /src\/price\.js/, 'the project\'s own hook still answers');
  assert.match(hook(root, { ...asPlugin(root), CLAUDE_PLUGIN_ROOT: tmpdir() }), /src\/price\.js/, 'another plugin changes nothing');

  // A clone holds the paths of the machine that set the project up.
  const swap = async file => { const target = path.join(root, file); await writeFile(target, readFileSync(target, 'utf8').replaceAll(JSON.stringify(pkg).slice(1, -1), '/gone')); };
  await swap('.claude/settings.json'); await swap('.mcp.json');
  assert.match(hook(root), /src\/price\.js/);
  assert.ok(await tools(root) > 5);
});

test('--plugin in a project that is set up removes the copies and keeps what is the user\'s', async t => {
  const { root } = await project(t);
  assert.equal(gw(root, '--yes', '--ide', 'claude-code').status, 0);
  const settings = path.join(root, '.claude/settings.json');
  await writeFile(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, 'utf8')), model: 'opus' }, null, 2));
  const moved = gw(root, '--yes', '--plugin');
  assert.equal(moved.status, 0, moved.stdout + moved.stderr);
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), { model: 'opus' });
  assert.ok(!existsSync(path.join(root, '.claude/skills')) && !existsSync(path.join(root, '.mcp.json')));
  assert.match(hook(root), /src\/price\.js/);
});
