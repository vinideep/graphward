/**
 * The setup UI: prompts driven by real keypress parsing on a fake terminal, and the plain fallback
 * used in CI and pipes (no prompts, no escape codes, defaults returned).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { Ui, PromptCancelled, colorEnabled } from '../dist/cli/ui.js';

function terminal() {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  let text = '';
  const output = { isTTY: true, columns: 100, write: chunk => { text += chunk; return true; } };
  const ui = new Ui(input, output, { FORCE_COLOR: '0' });
  const keys = (...sequence) => { let delay = 5; for (const key of sequence) { setTimeout(() => input.write(key), delay); delay += 5; } };
  return { ui, keys, output: () => text };
}
const DOWN = '\x1b[B', UP = '\x1b[A', ENTER = '\r', SPACE = ' ';
const plain = () => { let text = ''; return { ui: new Ui(Object.assign(new PassThrough(), { isTTY: false }), { isTTY: false, write: c => { text += c; } }, {}), output: () => text }; };

test('select moves with the arrow keys and confirms with enter', async () => {
  const { ui, keys, output } = terminal();
  keys(DOWN, DOWN, UP, ENTER);
  const value = await ui.select('Pick one', [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }, { value: 'c', label: 'Gamma' }]);
  assert.equal(value, 'b');
  assert.match(output(), /◇  Pick one  · Beta/);
});

test('multiselect starts from the detected selection, toggles with space and requires one choice', async () => {
  const { ui, keys, output } = terminal();
  // Starts with claude-code selected: deselect it, try to confirm (refused), then pick codex.
  keys(SPACE, ENTER, DOWN, SPACE, ENTER);
  const value = await ui.multiselect('Agents', [{ value: 'claude-code', label: 'Claude Code', hint: 'detected' }, { value: 'codex', label: 'Codex' }], ['claude-code'], { required: true });
  assert.deepEqual(value, ['codex']);
  assert.match(output(), /Select at least one/);
  assert.match(output(), /◇  Agents  · Codex/);
});

test('ctrl+c cancels a prompt', async () => {
  const { ui, keys } = terminal();
  keys('\x03');
  await assert.rejects(ui.select('Pick', [{ value: 1, label: 'One' }]), PromptCancelled);
});

test('steps report success with timing and failure with the error', async () => {
  const { ui, output } = terminal();
  assert.equal(await ui.step('Working', async update => { update('half way'); return 42; }, value => `Done with ${value}`), 42);
  await assert.rejects(ui.step('Breaking', async () => { throw new Error('disk full'); }), /disk full/);
  assert.match(output(), /✔  Done with 42  \d+\.\ds/);
  assert.match(output(), /✖  Breaking: disk full/);
});

test('without a terminal, prompts return their defaults and print plain lines', async () => {
  const { ui, output } = plain();
  assert.equal(ui.interactive, false);
  assert.equal(await ui.select('Profile', [{ value: 'full', label: 'Full' }, { value: 'light', label: 'Lightweight' }]), 'full');
  assert.deepEqual(await ui.multiselect('Agents', [{ value: 'codex', label: 'Codex' }], ['codex']), ['codex']);
  await ui.step('Step', async () => 1);
  assert.doesNotMatch(output(), /\x1b\[/, 'no escape codes outside a terminal');
});

test('colour follows NO_COLOR, FORCE_COLOR, CI and the terminal', () => {
  assert.equal(colorEnabled({ isTTY: true }, {}), true);
  assert.equal(colorEnabled({ isTTY: true }, { NO_COLOR: '' }), false);
  assert.equal(colorEnabled({ isTTY: true }, { CI: 'true' }), false);
  assert.equal(colorEnabled({ isTTY: false }, { FORCE_COLOR: '1' }), true);
  assert.equal(colorEnabled({ isTTY: false }, {}), false);
});

test('FORCE_COLOR=0 turns colour off even in a terminal', () => {
  assert.equal(colorEnabled({ isTTY: true }, { FORCE_COLOR: '0' }), false);
});
