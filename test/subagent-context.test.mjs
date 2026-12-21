/**
 * Sub-agents get the context pack for their own task (SubagentStart). Before, only the main agent
 * got a pack; Explore and general-purpose sub-agents searched from nothing.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runHook, claudeCodeHookSettings } from '../dist/hooks/index.js';

async function project(t, hooks = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-subagent-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, 'src/billing.js'), 'export function computeInvoiceTotal(lines) {\n  return lines.reduce((sum, line) => sum + line.amount * line.quantity, 0);\n}\n');
  await writeFile(path.join(root, 'src/shipping.js'), 'export function shippingLabel(order) {\n  return `${order.id} to ${order.city}`;\n}\n');
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ providers: { policy: 'native' }, hooks: { promptContext: 'auto', requireValidationOnStop: false, ...hooks } }));
  return root;
}

const task = (root, prompt, type = 'Explore') => runHook('pre-tool-use', root, { session_id: 'sub', cwd: root, tool_name: 'Agent', tool_input: { description: 'find it', prompt, subagent_type: type } }, 'claude-code');
const start = async (root, type = 'Explore') => {
  const result = await runHook('subagent-start', root, { session_id: 'sub', cwd: root, hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: type }, 'claude-code');
  return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : undefined;
};

test('a sub-agent gets the context pack for its own task, once', async t => {
  const root = await project(t);
  await task(root, 'Find where the invoice total is computed from the invoice lines and report the file.');
  const output = await start(root);
  assert.equal(output.hookEventName, 'SubagentStart');
  assert.match(output.additionalContext, /^GraphWard context for your task/);
  assert.match(output.additionalContext, /src\/billing\.js:1/);
  assert.equal(await start(root), undefined, 'no pending task, no pack');
});

test('parallel sub-agents each get their own task, matched by agent type', async t => {
  const root = await project(t);
  await task(root, 'Find where the shipping label text for an order is built and report the file.', 'general-purpose');
  await task(root, 'Find where the invoice total is computed from the invoice lines and report the file.', 'Explore');
  assert.match((await start(root, 'Explore')).additionalContext, /src\/billing\.js/);
  assert.match((await start(root, 'general-purpose')).additionalContext, /src\/shipping\.js/);
});

test('off with subagentContext "off" or without the prompt pack', async t => {
  for (const hooks of [{ subagentContext: 'off' }, { promptContext: 'off' }]) {
    const root = await project(t, hooks);
    await task(root, 'Find where the invoice total is computed from the invoice lines and report the file.');
    assert.equal(await start(root), undefined, JSON.stringify(hooks));
  }
});

test('Claude Code installs the SubagentStart hook', () => {
  const settings = JSON.parse(claudeCodeHookSettings());
  assert.match(settings.hooks.SubagentStart[0].hooks[0].command, / hook subagent-start --host claude-code$/);
});
