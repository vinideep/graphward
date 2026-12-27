import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { LANGUAGE_EXTENSIONS, languageLimits, languageOf, mostlyLimited, projectLanguages } from '../dist/languages.js';
import { buildPromptContext } from '../dist/context/prompt-context.js';

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(checkout, 'dist/cli/index.js');

async function project(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gw-unit-languages-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  return root;
}
const gw = (root, ...args) => { try { return execFileSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } }); } catch (error) { return error.stdout; } };

test('limits are named per language, and only where there are any', async t => {
  const root = await project(t, { 'a.ts': '', 'b.py': '', 'c.go': '', 'd.go': '', 'E.java': '', 'F.cs': '', 'node_modules/x/y.php': '' });
  const languages = await projectLanguages(root);
  assert.deepEqual(languages.map(item => [item.name, item.files])[0], ['Go', 2]);
  assert.ok(!languages.some(item => item.name === 'PHP'), 'installed packages do not count');
  const [links, search] = languageLimits(languages);
  assert.match(links, /^Go \(2 files\): .*Callers are not listed.*graphward verify/);
  assert.match(search, /^(?:Java|C#) \(1 file\), (?:Java|C#) \(1 file\): found by search only/);
  assert.deepEqual(mostlyLimited(languages).sort(), ['C#', 'Go', 'Java']);
  assert.deepEqual(languageLimits(await projectLanguages(await project(t, { 'a.js': '', 'b.py': '' }))), []);
  assert.deepEqual(mostlyLimited([{ name: 'JavaScript', support: 'full', files: 9 }, { name: 'Go', support: 'links', files: 2 }]), []);
});

test('the note with a request finds files in languages the graph does not read', async t => {
  for (const [file, text] of [['src/Price.cs', 'public static class Price {\n  public static int ComputePrice(int n) {\n    return n * 2;\n  }\n}\n'], ['src/Price.php', '<?php\nfunction ComputePrice($n) {\n  return $n * 2;\n}\n'], ['src/price.cpp', 'int ComputePrice(int n) {\n  return n * 2;\n}\n']]) {
    const pack = await buildPromptContext(await project(t, { [file]: text }), 'ComputePrice returns the wrong number for negative values, fix it');
    assert.ok(pack?.text.includes(file), file);
  }
});

test('status of a C# project names the limits instead of errors nothing repairs', async t => {
  const root = await project(t, { 'src/Price.cs': 'class Price { int Compute(int n) { return n; } }\n' });
  assert.match(gw(root, '--yes', '--ide', 'claude-code'), /Languages {2}C# \(1 file\): found by search only/);
  const status = gw(root, 'status');
  assert.doesNotMatch(status, /✖|All good/);
  assert.match(status, /Tests: no test command found/);
  assert.match(status, /Working, with limited support for C#\./);
});

test('the README table matches what the code supports', async () => {
  const readme = await readFile(path.join(checkout, 'README.md'), 'utf8');
  const rows = readme.split('\n').filter(line => line.startsWith('| ') && /\| yes \|/.test(line)).map(line => line.split('|').map(cell => cell.trim()));
  const support = new Map(rows.flatMap(([, names, , links, callers]) => names.split(', ').map(name => [name, callers === 'yes' ? 'full' : links === 'yes' ? 'links' : 'search'])));
  for (const extension of LANGUAGE_EXTENSIONS) {
    const { name, support: actual } = languageOf(`x${extension}`);
    for (const part of name.split('/').map(item => item === 'C++' || !name.includes('/') ? item : 'C')) assert.equal(support.get(part), actual, part);
  }
  assert.ok(readme.split('\n').length <= 80, 'one screen');
});
