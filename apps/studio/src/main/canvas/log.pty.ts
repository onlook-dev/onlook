import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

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
