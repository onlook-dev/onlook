import { expect, it } from 'bun:test';
import { createLatestWriter } from './latest-writer.js';

it('coalesces rapid revisions into one write of the latest value', async () => {
  const written: number[] = [];
  const writer = createLatestWriter<number>(async (value) => { written.push(value); });
  const waits = Array.from({ length: 20 }, (_, index) => writer.enqueue(index));
  await Promise.all(waits);
  expect(written).toEqual([19]);
  expect(writer.phase()).toBe('idle');
});

it('keeps only the latest pending revision while a write is in flight', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const written: number[] = [];
  const writer = createLatestWriter<number>(async (value) => {
    written.push(value);
    if (value === 1) await gate;
  });
  const first = writer.enqueue(1);
  await Promise.resolve();
  expect(writer.phase()).toBe('writing');
  for (let revision = 2; revision <= 20; revision += 1) void writer.enqueue(revision);
  expect(writer.phase()).toBe('pending');
  release();
  await first;
  expect(written).toEqual([1, 20]);
});

it('cancels pending writes and ignores a stale completion', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const written: number[] = [];
  const writer = createLatestWriter<number>(async (value, signal) => {
    await gate;
    signal.throwIfAborted();
    written.push(value);
  });
  const first = writer.enqueue(1);
  await Promise.resolve();
  void writer.enqueue(2).catch(() => {});
  writer.cancel();
  release();
  await expect(first).rejects.toThrow();
  expect(written).toEqual([]);
  await writer.enqueue(3);
  expect(written).toEqual([3]);
});

it('recovers after failure and merges every queued history entry in order', async () => {
  const written: number[][] = [];
  const writer = createLatestWriter<number[]>(async (value) => {
    if (value[0] === 0) throw new Error('disk unavailable');
    written.push(value);
  }, (before, next) => [...before, ...next]);
  await expect(writer.enqueue([0])).rejects.toThrow('disk unavailable');
  await Promise.all([writer.enqueue([1]), writer.enqueue([2, 3])]);
  expect(written).toEqual([[1, 2, 3]]);
});
