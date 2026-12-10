import { afterEach, describe, expect, it } from 'bun:test';
import { PNG } from 'pngjs';
import { CompareClient } from './compare-client.js';

const clients: CompareClient[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
});

function client(): CompareClient {
  const made = new CompareClient(new URL('./compare-worker.ts', import.meta.url));
  clients.push(made);
  return made;
}

function png(shade = 180, size = 10): Uint8Array {
  const image = new PNG({ width: size, height: size });
  for (let index = 0; index < size * size; index += 1) {
    image.data[index * 4] = shade;
    image.data[index * 4 + 1] = shade;
    image.data[index * 4 + 2] = shade;
    image.data[index * 4 + 3] = 255;
  }
  return new Uint8Array(PNG.sync.write(image));
}

describe('CompareClient', () => {
  it('compares in its own thread and answers metrics and a diff', async () => {
    const outcome = await client().compare(png(180), png(90));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.metrics.changedPixels).toBe(100);
    const diff = PNG.sync.read(Buffer.from(outcome.diffPng));
    expect(diff.width).toBe(10);
  });

  it('answers a size mismatch as a reason, not a crash', async () => {
    expect(await client().compare(png(180), png(180, 11))).toEqual({ ok: false, reason: 'size-mismatch' });
  });

  it('answers corrupt bytes as unreadable', async () => {
    const outcome = await client().compare(png(), new Uint8Array([1, 2, 3, 4]));
    expect(outcome).toEqual({ ok: false, reason: 'unreadable-image' });
  });

  it('stops answering a comparison that was cancelled', async () => {
    const controller = new AbortController();
    const pending = client().compare(png(180), png(90), controller.signal);
    controller.abort();
    expect(await pending).toEqual({ ok: false, reason: 'cancelled' });
  });

  it('refuses to start for an already-cancelled comparison', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await client().compare(png(), png(), controller.signal)).toEqual({ ok: false, reason: 'cancelled' });
  });
});
