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
  expect(sweepStoredImages(request, [], false)).toBe(0);
  Atomics.add(new Int32Array(request.signal), 0, 1);
  expect(sweepStoredImages(request, [], true)).toBe(0);
  expect(existsSync(blob)).toBe(true);
});

test('unknown state versions preserve every image rather than guessing roots', () => {
  const { request, blob } = fixture();
  writeFileSync(join(request.root, 'composer-drafts.json'), JSON.stringify({ version: 99, data: {} }));
  expect(sweepStoredImages(request, [], true)).toBe(0);
  expect(existsSync(blob)).toBe(true);
});
