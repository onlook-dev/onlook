import { expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

it('verifies crash safety, post-write cancellation and partial history recovery in real Node processes', () => {
  const child = spawnSync('node', [
    '--import', resolve(import.meta.dirname, '../../../../tests/apparatus/node-test-preload.ts'), '--test', '--test-timeout=15000',
    'apps/studio/src/main/fs-atomic.pty.ts', 'apps/studio/src/main/canvas/log.pty.ts',
  ], { cwd: resolve(import.meta.dirname, '../../../..'), encoding: 'utf8', timeout: 25_000 });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`${child.stdout}\n${child.stderr}`);
  expect(child.stdout).toContain('aborting an asynchronous save after its temporary write preserves the previous document');
  expect(child.stdout).toContain('killing an asynchronous writer before rename preserves the previous document');
  expect(child.stdout).toContain('the same Canvas log owner recovers from a partial append rejection');
  for (const scenario of ['migration', 'compaction', 'recovery']) {
    expect(child.stdout).toContain(`Canvas history ${scenario} syncs the file before rename and the directory after replacement`);
  }
}, 30_000);
