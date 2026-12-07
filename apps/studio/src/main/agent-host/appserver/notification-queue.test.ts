import { expect, it } from 'bun:test';
import { NotificationQueue } from './notification-queue.js';

it('keeps reentrant notifications behind the callback that enqueued them', () => {
  const queue = new NotificationQueue(() => {});
  const order: number[] = [];
  queue.enqueue(() => {
    order.push(1);
    void queue.enqueue(() => { order.push(3); });
    order.push(2);
  });
  expect(order).toEqual([1, 2, 3]);
});

it('runs synchronous notifications immediately and queues behind asynchronous work', async () => {
  const failures: unknown[] = [];
  const queue = new NotificationQueue((error) => failures.push(error));
  const order: number[] = [];
  queue.enqueue(() => { order.push(1); });
  expect(order).toEqual([1]);
  const pending = Promise.withResolvers<void>();
  const first = queue.enqueue(async () => { order.push(2); await pending.promise; order.push(3); });
  const second = queue.enqueue(() => { order.push(4); });
  expect(order).toEqual([1, 2]);
  pending.resolve();
  await Promise.all([first, second]);
  expect(order).toEqual([1, 2, 3, 4]);
  expect(failures).toEqual([]);
});

it('releases queued callers on close and discards stale asynchronous continuations', async () => {
  const queue = new NotificationQueue(() => {});
  const pending = Promise.withResolvers<void>();
  const first = queue.enqueue(() => pending.promise);
  let ran = false;
  const queued = queue.enqueue(() => { ran = true; });
  queue.close();
  await queued;
  pending.resolve();
  await first;
  queue.enqueue(() => { ran = true; });
  expect(ran).toBe(false);
});

it('allows a synchronous notification to close its own draining owner', async () => {
  const queue = new NotificationQueue(() => {});
  let discarded: void | Promise<void> = undefined;
  let ran = false;
  queue.enqueue(() => {
    discarded = queue.enqueue(() => { ran = true; });
    queue.close();
  });
  await discarded;
  expect(ran).toBe(false);
});

it('reports failures and continues draining the current owner', async () => {
  const failures: unknown[] = [];
  const queue = new NotificationQueue((error) => failures.push(error));
  const pending = Promise.withResolvers<void>();
  const first = queue.enqueue(() => pending.promise);
  const throwing = queue.enqueue(() => { throw new Error('synchronous'); });
  let ran = false;
  const next = queue.enqueue(() => { ran = true; });
  pending.reject(new Error('asynchronous'));
  await Promise.all([first, throwing, next]);
  expect(failures).toHaveLength(2);
  expect(ran).toBe(true);
});
