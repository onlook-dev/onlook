import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { removeAbandonedAtomicFiles, writeAtomicFile } from './fs-atomic.js';

test('aborting an asynchronous save after its temporary write preserves the previous document and allows another save', () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-async-abort-'));
  const path = join(root, 'state.json');
  const before = '{"version":1,"data":"previous complete state"}\n';
  writeAtomicFile(path, before, { mode: 0o600 });
  const moduleUrl = pathToFileURL(resolve('apps/studio/src/main/fs-atomic.ts')).href;
  const program = `
    import assert from 'node:assert/strict';
    import promises from 'node:fs/promises';
    import { readFileSync, readdirSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const path = ${JSON.stringify(path)};
    const root = ${JSON.stringify(root)};
    const before = ${JSON.stringify(before)};
    const next = JSON.stringify({ version: 1, data: 'aborted complete state' });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let reached;
    const written = new Promise((resolve) => { reached = resolve; });
    const originalOpen = promises.open;
    let intercepted = false;
    promises.open = async (...args) => {
      const file = await originalOpen(...args);
      if (!intercepted && String(args[0]).startsWith(path + '.') && String(args[0]).endsWith('.tmp')) {
        intercepted = true;
        const originalWriteFile = file.writeFile.bind(file);
        file.writeFile = async (...writeArgs) => {
          await originalWriteFile(...writeArgs);
          reached(String(args[0]));
          await gate;
        };
      }
      return file;
    };
    syncBuiltinESMExports();
    const { writeAtomicFileAsync } = await import(${JSON.stringify(moduleUrl)});
    const controller = new AbortController();
    const saving = writeAtomicFileAsync(path, next, { signal: controller.signal });
    const rejected = assert.rejects(saving, { name: 'AbortError' });
    const temp = await written;
    assert.equal(readFileSync(temp, 'utf8'), next);
    assert.equal(readFileSync(path, 'utf8'), before);
    controller.abort();
    release();
    await rejected;
    assert.equal(readFileSync(path, 'utf8'), before);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), JSON.parse(before));
    assert.deepEqual(readdirSync(root), ['state.json']);
    const recovered = '{"version":1,"data":"recovered"}\\n';
    await writeAtomicFileAsync(path, recovered);
    assert.equal(readFileSync(path, 'utf8'), recovered);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 1, data: 'recovered' });
    assert.deepEqual(readdirSync(root), ['state.json']);
    process.stdout.write('atomic abort verified\\n');
  `;
  const child = spawnSync(process.execPath, ['--import', './tests/apparatus/node-test-preload.ts', '--input-type=module', '--eval', program], { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, 'atomic abort verified\n');
});

test('a process killed after its temporary file is synced cannot corrupt the committed file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-atomic-kill-'));
  const path = join(root, 'state.json');
  const before = '{"version":1,"data":"previous complete state"}\n';
  writeAtomicFile(path, before, { mode: 0o600 });
  const moduleUrl = pathToFileURL(resolve('apps/studio/src/main/fs-atomic.ts')).href;
  const program = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    fs.renameSync = () => {
      process.send('before-rename');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };
    syncBuiltinESMExports();
    const { writeAtomicFile } = await import(${JSON.stringify(moduleUrl)});
    writeAtomicFile(${JSON.stringify(path)}, JSON.stringify({version:1,data:'next'.repeat(1000000)}), {mode:0o600});
  `;
  const child = spawn(process.execPath, ['--import', './tests/apparatus/node-ts-resolve.ts', '--input-type=module', '--eval', program], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let errors = '';
  child.stderr?.on('data', (bytes: Buffer) => { errors += bytes.toString(); });
  const ready = once(child, 'message', { signal: AbortSignal.timeout(5_000) });
  const earlyExit = once(child, 'exit').then(() => { throw new Error(`writer exited before rename: ${errors}`); });
  try {
    const [message] = await Promise.race([ready, earlyExit]);
    assert.equal(message, 'before-rename');
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    const [, signal] = await exited;
    assert.equal(signal, 'SIGKILL');
    assert.equal(readFileSync(path, 'utf8'), before);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.ok(existsSync(`${path}.${String(child.pid)}.tmp`));
    writeAtomicFile(path, '{"version":1,"data":"recovered"}\n', { mode: 0o600 });
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).data, 'recovered');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    void earlyExit.catch(() => undefined);
  }
});

test('killing an asynchronous writer before rename preserves the previous document', async () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-async-kill-'));
  const path = join(root, 'state.json');
  const before = '{"version":1,"data":"previous complete state"}\n';
  writeAtomicFile(path, before, { mode: 0o600 });
  const moduleUrl = pathToFileURL(resolve('apps/studio/src/main/fs-atomic.ts')).href;
  const program = `
    import promises from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    promises.rename = async () => {
      process.send('before-rename');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };
    syncBuiltinESMExports();
    const { writeAtomicFileAsync } = await import(${JSON.stringify(moduleUrl)});
    await writeAtomicFileAsync(${JSON.stringify(path)}, JSON.stringify({version:1,data:'next'.repeat(1000000)}));
  `;
  const child = spawn(process.execPath, ['--import', './tests/apparatus/node-ts-resolve.ts', '--input-type=module', '--eval', program], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let errors = '';
  child.stderr?.on('data', (bytes: Buffer) => { errors += bytes.toString(); });
  const ready = once(child, 'message', { signal: AbortSignal.timeout(5_000) });
  const earlyExit = once(child, 'exit').then(() => { throw new Error(`writer exited before rename: ${errors}`); });
  try {
    const [message] = await Promise.race([ready, earlyExit]);
    assert.equal(message, 'before-rename');
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    const [, signal] = await exited;
    assert.equal(signal, 'SIGKILL');
    assert.equal(readFileSync(path, 'utf8'), before);
    assert.ok(readdirSync(root).some((name) => name.endsWith('.tmp')));
    await removeAbandonedAtomicFiles(root, ['state.json']);
    assert.deepEqual(readdirSync(root), ['state.json']);
    assert.equal(readFileSync(path, 'utf8'), before);
    const { writeAtomicFileAsync } = await import('./fs-atomic.js');
    await writeAtomicFileAsync(path, '{"version":1,"data":"recovered"}\n');
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).data, 'recovered');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    void earlyExit.catch(() => undefined);
  }
});
