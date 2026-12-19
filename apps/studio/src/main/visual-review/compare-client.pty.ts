import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PNG } from 'pngjs';
import { CompareClient } from './compare-client.js';

function png(shade: number, size = 12): Uint8Array {
  const image = new PNG({ width: size, height: size });
  for (let index = 0; index < size * size; index += 1) {
    image.data[index * 4] = shade;
    image.data[index * 4 + 1] = shade;
    image.data[index * 4 + 2] = shade;
    image.data[index * 4 + 3] = 255;
  }
  return new Uint8Array(PNG.sync.write(image));
}

test('the comparison worker answers from its own thread under Node', async () => {
  const client = new CompareClient(new URL('./compare-worker.ts', import.meta.url));
  try {
    const outcome = await client.compare(png(200), png(80));
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.metrics.totalPixels, 144);
    assert.equal(outcome.metrics.changedPixels, 144);
    const diff = PNG.sync.read(Buffer.from(outcome.diffPng));
    assert.equal(diff.width, 12);
    assert.equal(diff.height, 12);
  } finally {
    client.close();
  }
});

test('a mismatched pair is answered as a reason, and a close settles nothing twice', async () => {
  const client = new CompareClient(new URL('./compare-worker.ts', import.meta.url));
  assert.deepEqual(await client.compare(png(1), png(2, 13)), { ok: false, reason: 'size-mismatch' });
  client.close();
  client.close();
});
