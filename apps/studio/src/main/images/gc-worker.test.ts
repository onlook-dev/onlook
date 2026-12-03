import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sweepStoredImages, type ImageSweep } from './gc-worker.js';

function fixture(): { request: ImageSweep; blob: string } {
  const root = mkdtempSync(join(tmpdir(), 'image-sweep-'));
  const directory = join(root, 'image-blobs', 'abcdef123456');
  mkdirSync(directory, { recursive: true });
  const blob = join(directory, '11111111-1111-4111-8111-111111111111');
  writeFileSync(blob, 'image');
  return { blob, request: { root, canvasDir: join(root, 'canvas'), roots: [], signal: new SharedArrayBuffer(4), version: 0 } };
}

test('an invalidated or incomplete image sweep never deletes candidates', () => {
  const { request, blob } = fixture();
  expect(sweepStoredImages(request, () => ({ roots: [], complete: false }))).toBe(0);
  Atomics.add(new Int32Array(request.signal), 0, 1);
  expect(sweepStoredImages(request, () => { throw new Error('stale sweep read transcripts'); })).toBe(0);
  expect(existsSync(blob)).toBe(true);
});

test('unknown state versions preserve every image rather than guessing roots', () => {
  const { request, blob } = fixture();
  writeFileSync(join(request.root, 'composer-drafts.json'), JSON.stringify({ version: 99, data: {} }));
  expect(sweepStoredImages(request, () => ({ roots: [], complete: true }))).toBe(0);
  expect(existsSync(blob)).toBe(true);
});

test('an empty blob store does not load transcripts', () => {
  const { request } = fixture();
  const empty = { ...request, root: join(request.root, 'empty') };
  expect(sweepStoredImages(empty, () => { throw new Error('empty sweep read transcripts'); })).toBe(0);
});

test('a reference published during root discovery cancels deletion', () => {
  const { request, blob } = fixture();
  expect(sweepStoredImages(request, () => {
    Atomics.add(new Int32Array(request.signal), 0, 1);
    return { roots: [], complete: true };
  })).toBe(0);
  expect(existsSync(blob)).toBe(true);
});

test('a blob registered after candidate discovery is never swept', () => {
  const { request, blob } = fixture();
  const fresh = join(request.root, 'image-blobs', 'abcdef123456', '22222222-2222-4222-8222-222222222222');
  expect(sweepStoredImages(request, () => {
    writeFileSync(fresh, 'new image');
    return { roots: [], complete: true };
  })).toBe(1);
  expect(existsSync(blob)).toBe(false);
  expect(existsSync(fresh)).toBe(true);
});
