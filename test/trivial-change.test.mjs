/** Stop skips tests only for provably comment- or blank-line-only changes. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isCommentOnlyChange } from '../dist/verify/trivial-change.js';
import { runHook } from '../dist/hooks/index.js';

const git = (root, ...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, stdio: 'pipe' });

async function repo(t, files) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-trivial-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base');
  return root;
}

const TS = '// Computes the retreival score.\nexport function score(a: number) {\n  /* weight */\n  return a * 2; // double\n}\nconst url = "http://example.com/a";\n';

test('comment and blank-line edits are trivial; code, strings and commenting-out are not', async t => {
  const root = await repo(t, { 'src/a.ts': TS, 'src/b.py': 'def f(x):\n    # retreival\n    return x\n', 'src/c.ts': TS });
  const check = async (file, content) => { await writeFile(path.join(root, file), content); return isCommentOnlyChange(root, file); };
  assert.equal(await check('src/a.ts', TS.replace('retreival', 'retrieval')), true, 'line comment typo');
  assert.equal(await check('src/a.ts', TS.replace('export function', '\n\nexport function')), true, 'blank lines');
  assert.equal(await check('src/a.ts', TS.replace('/* weight */', '/* weighting factor */')), true, 'block comment');
  assert.equal(await check('src/a.ts', TS.replace('a * 2; // double', 'a * 3; // double')), false, 'code change');
  assert.equal(await check('src/a.ts', TS.replace('// double', '// triple').replace('a * 2', 'a*2')), false, 'reformatting a code line');
  assert.equal(await check('src/a.ts', TS.replace('example.com/a', 'example.com/b')), false, '// inside a string');
  assert.equal(await check('src/a.ts', TS.replace('  return a * 2; // double\n', '  /*\n  return a * 2; // double\n  */\n')), false, 'code commented out');
  assert.equal(await check('src/a.ts', TS + '// note\nconsole.log(1);\n'), false, 'comment plus code');
  assert.equal(await check('src/b.py', 'def f(x):\n    # retrieval\n    return x\n'), true, 'python comment');
  assert.equal(await check('src/b.py', 'def f(x):\n    # retreival\n  return x\n'), false, 'python indentation is code');
  assert.equal(await isCommentOnlyChange(root, 'src/c.ts'), false, 'unchanged file');
  await writeFile(path.join(root, 'src/new.ts'), '// only a comment\n');
  assert.equal(await isCommentOnlyChange(root, 'src/new.ts'), false, 'untracked file');
});

test('Stop runs nothing for a comment-only change but still blocks unverified code', async t => {
  const root = await repo(t, {
    'src/a.ts': TS,
    'package.json': JSON.stringify({ scripts: { test: 'exit 1' } }),
    '.graphward/gw.config.json': JSON.stringify({ providers: { policy: 'native' }, hooks: { stopBlockUnverified: true } }),
  });
  const stop = async () => (await runHook('stop', root, { session_id: 's', cwd: root }, 'claude-code')).stdout ?? '';
  await writeFile(path.join(root, 'src/a.ts'), TS.replace('retreival', 'retrieval'));
  assert.equal(await stop(), '');
  await writeFile(path.join(root, 'src/a.ts'), TS.replace('retreival', 'retrieval').replace('a * 2', 'a * 3'));
  assert.match(await stop(), /"decision"\s*:\s*"block"/);
});
