import { expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeAtomicFile, writeAtomicFileAsync } from './fs-atomic.js';

it('an interrupted asynchronous write leaves the previous complete file valid', async () => {
  const root = mkdtempSync(join(tmpdir(), 'atomic-async-'));
  const path = join(root, 'state.json');
  const previous = '{"version":1,"data":"previous"}\n';
  writeAtomicFile(path, previous, { mode: 0o600 });
  await expect(writeAtomicFileAsync(path, '{"version":1,"data":"next"}\n', { signal: AbortSignal.abort() })).rejects.toThrow();
  expect(readFileSync(path, 'utf8')).toBe(previous);
  expect(readdirSync(root)).toEqual(['state.json']);
  await writeAtomicFileAsync(path, '{"version":1,"data":"recovered"}\n');
  expect(JSON.parse(readFileSync(path, 'utf8')).data).toBe('recovered');
  expect(statSync(path).mode & 0o777).toBe(0o600);
});
