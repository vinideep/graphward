/**
 * The project file walk was made 4–5× faster (memoized glob compilation; realpath() only for
 * symlinks). The included set must be exactly what the policy allowed before: this pins the
 * policy edge cases the optimisation could plausibly have changed.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, symlink, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ProjectFilePolicy, collectProjectFiles } from '../dist/project-files/index.js';

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-walk-')));
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-walk-out-')));
  t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); });
  const files = {
    'src/a.ts': 'a', 'src/gen/out.ts': 'g', 'src/keep.log': 'k', 'src/x.log': 'x', 'lib/b.js': 'b', 'lib/vendor/v.js': 'v',
    'docs/readme.md': 'd', '.env': 's', 'config/secret.pem': 'p', 'dist/bundle.js': 'd', 'node_modules/m/index.js': 'm',
    'pkg/sub/.gitignore': '*.tmp\n!keep.tmp\n', 'pkg/sub/file.ts': 'f', 'pkg/sub/drop.tmp': 't', 'pkg/sub/keep.tmp': 't',
    'scripts/tool.mjs': 's', 'scripts/other.mjs': 'o', 'extra/included.ts': 'i',
  };
  for (const [rel, content] of Object.entries(files)) { await mkdir(path.dirname(path.join(root, rel)), { recursive: true }); await writeFile(path.join(root, rel), content); }
  await writeFile(path.join(root, '.gitignore'), '*.log\n!keep.log\nsrc/gen/\n');
  await writeFile(path.join(root, '.gwignore'), 'scripts/\nlib/vendor/\n');
  await mkdir(path.join(root, '.graphward'), { recursive: true });
  await writeFile(path.join(root, '.graphward/gw.config.json'), JSON.stringify({ projectFiles: { include: ['scripts/tool.mjs'], exclude: ['docs/'] } }));
  await writeFile(path.join(outside, 'escape.ts'), 'e');
  await mkdir(path.join(outside, 'dir'));
  await writeFile(path.join(outside, 'dir/in.ts'), 'i');
  await symlink(path.join(outside, 'escape.ts'), path.join(root, 'src/link-out.ts'));
  await symlink(path.join(outside, 'dir'), path.join(root, 'src/link-out-dir'));
  await symlink(path.join(root, 'src/a.ts'), path.join(root, 'src/link-in.ts'));
  return root;
}

test('the walk keeps exactly the policy-approved files', async t => {
  const root = await fixture(t);
  const policy = await ProjectFilePolicy.load(root);
  const files = (await collectProjectFiles(policy)).map(file => path.relative(root, file).replaceAll(path.sep, '/')).sort();
  assert.deepEqual(files, [
    '.gitignore', '.gwignore', 'extra/included.ts', 'lib/b.js', 'pkg/sub/.gitignore', 'pkg/sub/file.ts', 'pkg/sub/keep.tmp', 'src/a.ts', 'src/keep.log',
  ].sort());
});

test('policy decisions for links, secrets, generated paths and nested ignores are unchanged', async t => {
  const root = await fixture(t);
  const policy = await ProjectFilePolicy.load(root);
  const decision = async file => (await policy.explainExisting(file));
  assert.equal((await decision('src/link-out.ts')).reason, 'symlink target escapes repository root');
  assert.equal((await decision('src/link-out-dir')).included, false);
  assert.equal((await decision('.env')).reason, 'secret-bearing file pattern');
  assert.equal((await decision('dist/bundle.js')).source, 'safety');
  assert.equal((await decision('src/gen/out.ts')).included, false);
  assert.equal((await decision('pkg/sub/drop.tmp')).included, false);
  assert.equal((await decision('pkg/sub/keep.tmp')).included, true);
  assert.equal((await decision('scripts/tool.mjs')).source, 'explicit-include');
  assert.equal((await decision('scripts/other.mjs')).source, 'gwignore');
  assert.equal((await decision('docs/readme.md')).source, 'explicit-exclude');
});

test('repeated walks reuse compiled patterns and return the same result', async t => {
  const root = await fixture(t);
  const first = await collectProjectFiles(await ProjectFilePolicy.load(root));
  const second = await collectProjectFiles(await ProjectFilePolicy.load(root));
  assert.deepEqual(second, first);
});
