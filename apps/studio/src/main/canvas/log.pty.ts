import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

for (const scenario of ['migration', 'compaction', 'recovery']) {
  test(`Canvas history ${scenario} syncs the file before rename and the directory after replacement while appends stay nondurable`, { skip: process.platform === 'win32' }, () => {
    const root = mkdtempSync(join(tmpdir(), 'canvas-history-durability-'));
    const path = join(root, 'history.jsonl');
    const moduleUrl = pathToFileURL(resolve('apps/studio/src/main/canvas/log.ts')).href;
    const program = `
      import assert from 'node:assert/strict';
      import { readFileSync, statSync, writeFileSync } from 'node:fs';
      import promises from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      const path = ${JSON.stringify(path)};
      const directory = ${JSON.stringify(root)};
      const scenario = ${JSON.stringify(scenario)};
      const events = [];
      const originalOpen = promises.open;
      const originalRename = promises.rename;
      promises.open = async (...args) => {
        const file = await originalOpen(...args);
        const originalSync = file.sync.bind(file);
        file.sync = async () => {
          await originalSync();
          events.push(args[0] === directory ? 'directory-sync' : 'file-sync');
        };
        return file;
      };
      promises.rename = async (...args) => {
        assert.equal(args[1], path);
        assert.deepEqual(events, ['file-sync']);
        assert.equal(statSync(path).ino, previousInode);
        await originalRename(...args);
        events.push('rename');
      };
      syncBuiltinESMExports();
      const { CANVAS_HISTORY_MAX_ENTRIES, createCanvasLog, readCanvasLog } = await import(${JSON.stringify(moduleUrl)});
      function entry(revision) {
        return {
          revision,
          at: '2026-12-01T00:00:00.000Z',
          author: 'user',
          op: { type: 'move', id: 'frame', x: revision, y: 0 },
          prior: { kind: 'fields', id: 'frame', fields: { x: 0, y: 0 } },
        };
      }
      const prefix = Array.from({ length: scenario === 'compaction' ? CANVAS_HISTORY_MAX_ENTRIES + 999 : 2 }, (_entry, index) => entry(index + 1));
      const header = JSON.stringify({ version: 1, format: 'canvas-history' }) + '\\n';
      const raw = scenario === 'migration'
        ? JSON.stringify(prefix)
        : header + prefix.map((entry) => JSON.stringify(entry) + '\\n').join('') + (scenario === 'recovery' ? '{"revision":' : '');
      writeFileSync(path, raw);
      const previousInode = statSync(path).ino;
      const owner = createCanvasLog(path);
      const next = entry(prefix.length + 1);
      await owner.append([next]);
      assert.deepEqual(events, ['file-sync', 'rename', 'directory-sync']);
      const replacementInode = statSync(path).ino;
      assert.notEqual(replacementInode, previousInode);
      const expected = [...prefix, next].slice(-CANVAS_HISTORY_MAX_ENTRIES);
      assert.deepEqual(readCanvasLog(path), expected);
      assert.equal(readFileSync(path, 'utf8'), header + expected.map((entry) => JSON.stringify(entry) + '\\n').join(''));
      events.length = 0;
      const later = entry(next.revision + 1);
      await owner.append([later]);
      assert.deepEqual(events, []);
      assert.equal(statSync(path).ino, replacementInode);
      assert.deepEqual(readCanvasLog(path), [...expected, later].slice(-CANVAS_HISTORY_MAX_ENTRIES));
      process.stdout.write('Canvas history durability verified\\n');
    `;
    const child = spawnSync(process.execPath, ['--import', './tests/apparatus/node-test-preload.ts', '--input-type=module', '--eval', program], { encoding: 'utf8', timeout: 10_000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, 'Canvas history durability verified\n');
  });
}

test('the same Canvas log owner recovers from a partial append rejection without retaining any of the failed batch', () => {
  const root = mkdtempSync(join(tmpdir(), 'canvas-history-append-failure-'));
  const path = join(root, 'history.jsonl');
  const moduleUrl = pathToFileURL(resolve('apps/studio/src/main/canvas/log.ts')).href;
  const program = `
    import assert from 'node:assert/strict';
    import { constants, readFileSync } from 'node:fs';
    import promises from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const path = ${JSON.stringify(path)};
    const failure = Object.assign(new Error('injected partial append failure'), { code: 'EIO' });
    const originalOpen = promises.open;
    const originalReadFile = promises.readFile;
    let injectFailure = false;
    let failedWrites = 0;
    let reads = 0;
    let partial = '';
    promises.readFile = async (...args) => {
      if (args[0] === path) reads += 1;
      return originalReadFile(...args);
    };
    promises.open = async (...args) => {
      const file = await originalOpen(...args);
      if (injectFailure && args[0] === path && typeof args[1] === 'number' && (args[1] & constants.O_APPEND) !== 0) {
        injectFailure = false;
        const originalWriteFile = file.writeFile.bind(file);
        file.writeFile = async (data) => {
          assert.ok(data.endsWith('\\n'));
          partial = data.slice(0, Math.floor(data.length / 2));
          assert.equal(partial.includes('\\n'), false);
          await originalWriteFile(partial);
          failedWrites += 1;
          throw failure;
        };
      }
      return file;
    };
    syncBuiltinESMExports();
    const { createCanvasLog, readCanvasLog } = await import(${JSON.stringify(moduleUrl)});
    function batch(batchId, firstRevision) {
      return Array.from({ length: 2 }, (_entry, index) => ({
        revision: firstRevision + index,
        at: '2026-12-01T00:00:00.000Z',
        author: 'user',
        op: { type: 'move', id: batchId + '-' + index, x: firstRevision + index, y: 0 },
        prior: { kind: 'fields', id: batchId + '-' + index, fields: { x: 0, y: 0 } },
        batchId,
      }));
    }
    const prefix = batch('committed-prefix', 1);
    const failed = batch('failed-batch', 3);
    const later = batch('later-batch', 5);
    const owner = createCanvasLog(path);
    await owner.append(prefix);
    const committed = readFileSync(path, 'utf8');
    assert.deepEqual(await owner.read(), prefix);
    assert.equal(reads, 0);
    injectFailure = true;
    await assert.rejects(owner.append(failed), (error) => error === failure);
    assert.equal(failedWrites, 1);
    assert.equal(reads, 0);
    assert.equal(readFileSync(path, 'utf8'), committed + partial);
    assert.deepEqual(await owner.read(), prefix);
    assert.equal(reads, 1);
    await owner.append(later);
    await owner.flush();
    const expected = [...prefix, ...later];
    assert.deepEqual(await owner.read(), expected);
    assert.equal(reads, 1);
    assert.deepEqual(await createCanvasLog(path).read(), expected);
    assert.deepEqual(readCanvasLog(path), expected);
    const raw = readFileSync(path, 'utf8');
    const lines = raw.trimEnd().split('\\n').map((line) => JSON.parse(line));
    assert.deepEqual(lines[0], { version: 1, format: 'canvas-history' });
    assert.deepEqual(lines.slice(1), [prefix, later]);
    assert.deepEqual(lines.slice(1).flat(), expected);
    assert.equal(raw.includes('failed-batch'), false);
    process.stdout.write('Canvas log recovery verified\\n');
  `;
  const child = spawnSync(process.execPath, ['--import', './tests/apparatus/node-test-preload.ts', '--input-type=module', '--eval', program], { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, 'Canvas log recovery verified\n');
});
