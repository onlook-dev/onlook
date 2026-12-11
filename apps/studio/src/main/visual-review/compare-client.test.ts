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

describe('CompareClient lifecycle', () => {
  const big = (shade: number): Uint8Array => png(shade, 900);

  it('answers every one of several concurrent comparisons', async () => {
    const made = client();
    const outcomes = await Promise.all([
      made.compare(png(10), png(20)),
      made.compare(png(30), png(40)),
      made.compare(png(50), png(60)),
    ]);
    expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, true, true]);
  });

  it('does not let a cancelled comparison hold the next one', async () => {
    const made = client();
    const controller = new AbortController();
    const stale = made.compare(big(180), big(90), controller.signal);
    const next = made.compare(png(10), png(20));
    controller.abort();
    expect(await stale).toEqual({ ok: false, reason: 'cancelled' });
    expect((await next).ok).toBe(true);
  });

  it('answers a queued comparison cancelled before it runs, and the running one still finishes', async () => {
    const made = client();
    const running = made.compare(big(180), big(90));
    const controller = new AbortController();
    const queued = made.compare(big(60), big(30), controller.signal);
    controller.abort();
    expect(await queued).toEqual({ ok: false, reason: 'cancelled' });
    expect((await running).ok).toBe(true);
  });

  it('settles pending work on close, and a later comparison starts a fresh worker', async () => {
    const made = client();
    const running = made.compare(big(180), big(90));
    made.close();
    expect(await running).toEqual({ ok: false, reason: 'worker-failed' });
    expect((await made.compare(png(1), png(2))).ok).toBe(true);
  });

  it('treats a repeated cancellation as one', async () => {
    const made = client();
    const controller = new AbortController();
    const pending = made.compare(big(180), big(90), controller.signal);
    controller.abort();
    controller.abort();
    expect(await pending).toEqual({ ok: false, reason: 'cancelled' });
    expect((await made.compare(png(3), png(4))).ok).toBe(true);
  });
});

describe('CompareClient limits', () => {
  it('refuses work past its queue limit, and admits it again once settled', async () => {
    const made = new CompareClient(new URL('./compare-worker.ts', import.meta.url), { maxPending: 2 });
    clients.push(made);
    const first = made.compare(png(180), png(90));
    const second = made.compare(png(60), png(30));
    expect(await made.compare(png(1), png(2))).toEqual({ ok: false, reason: 'queue-full' });
    expect((await first).ok).toBe(true);
    expect((await second).ok).toBe(true);
    expect((await made.compare(png(1), png(2))).ok).toBe(true);
  });

  it('refuses work past its byte budget, and frees the budget when a request is cancelled', async () => {
    // A 10x10 solid PNG is 95 bytes, so one pair is 190 and two are 380.
    const made = new CompareClient(new URL('./compare-worker.ts', import.meta.url), { maxBytes: 200 });
    clients.push(made);
    expect(await made.compare(png(180, 40), png(90, 40))).toEqual({ ok: false, reason: 'queue-full' });
    const controller = new AbortController();
    const first = made.compare(png(180, 10), png(90, 10), controller.signal);
    expect(await made.compare(png(1, 10), png(2, 10))).toEqual({ ok: false, reason: 'queue-full' });
    controller.abort();
    expect(await first).toEqual({ ok: false, reason: 'cancelled' });
    expect((await made.compare(png(1, 10), png(2, 10))).ok).toBe(true);
  });
});
