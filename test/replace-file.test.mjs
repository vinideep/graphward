import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { removeFile, replaceFile, retryWhileInUse } from '../dist/process/replace-file.js';
import { markRunning, runningVerification } from '../dist/verify/progress.js';
import { writeProtectedFile } from '../dist/manifest/lock.js';

const failing = (times, code) => { const action = async () => { action.calls++; if (action.calls <= times) throw Object.assign(new Error(code), { code }); return 'done'; }; action.calls = 0; return action; };

test('on Windows a file that is in use is tried again, for a while', async () => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const action = failing(3, code);
    assert.equal(await retryWhileInUse(action, 'win32'), 'done', code);
    assert.equal(action.calls, 4);
  }
  const never = failing(Infinity, 'EPERM');
  await assert.rejects(retryWhileInUse(never, 'win32', 60), { code: 'EPERM' });
  assert.ok(never.calls > 2);
});

test('missing files, and missing permissions on other systems, are reported at once', async () => {
  for (const [code, platform] of [['ENOENT', 'win32'], ['EPERM', 'linux'], ['EACCES', 'darwin']]) {
    const action = failing(1, code);
    await assert.rejects(retryWhileInUse(action, platform), { code });
    assert.equal(action.calls, 1, `${code} on ${platform}`);
  }
});

test('results and markers arrive while another program keeps opening the files', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gw-in-use-')));
  let reader;
  t.after(async () => {
    const gone = new Promise(resolve => reader?.once('exit', resolve));
    if (reader?.kill()) await gone;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const directory = path.join(root, '.graphward/.verify'), result = path.join(directory, 'result.json'), marker = path.join(directory, 'running.json');
  await writeProtectedFile(root, result, '0');
  // Holds each file open for 15 ms, lets go for 5 ms, and so on.
  reader = spawn(process.execPath, ['-e', `
    const { open } = require('node:fs/promises'), pause = ms => new Promise(done => setTimeout(done, ms));
    for (const file of process.argv.slice(1)) (async () => { for (;;) { const handle = await open(file).catch(() => undefined); await pause(15); await handle?.close(); await pause(5); } })();
    console.log('reading');`, result, marker], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(resolve => reader.stdout.once('data', resolve));
  for (let i = 1; i <= 25; i++) {
    const running = await markRunning(root, ['npm test'], {}, 'background');
    assert.equal((await runningVerification(root))?.pid, process.pid);
    await running.update('npm test');
    await writeProtectedFile(root, result, String(i));
    assert.equal(await readFile(result, 'utf8'), String(i));
    await running.clear();
    assert.equal(await runningVerification(root), undefined, 'a finished run leaves no marker that others would wait for');
  }
  await writeFile(`${result}.tmp`, 'last');
  await replaceFile(`${result}.tmp`, result);
  assert.equal(await readFile(result, 'utf8'), 'last');
  await removeFile(result); await removeFile(result);
  assert.deepEqual(await readdir(directory), []);
});
