import { expect, it } from 'bun:test';
import { readBounds } from './readBounds.js';

function fixture() {
  let next = 0;
  const timers = new Map<ReturnType<typeof setTimeout>, () => void>();
  const bounds = readBounds({
    delay: callback => { const id = ++next as unknown as ReturnType<typeof setTimeout>; timers.set(id, callback); return id; },
    clear: id => { timers.delete(id); },
  }, 2_000);
  return {
    bounds, timers,
    expire() { for (const [id, callback] of [...timers]) { timers.delete(id); callback(); } },
  };
}

it('releases a read that is never answered', () => {
  const test = fixture();
  const released: number[] = [];
  test.bounds.arm(7, () => released.push(7));
  expect(released).toEqual([]);
  test.expire();
  expect(released).toEqual([7]);
  expect(test.timers.size).toBe(0);
});

it('keeps an answered read from being released behind its own answer', () => {
  const test = fixture();
  let released = false;
  test.bounds.arm(7, () => { released = true; });
  test.bounds.settle(7);
  expect(test.timers.size).toBe(0);
  test.expire();
  expect(released).toBe(false);
});

it('bounds a read two callers wait on once', () => {
  const test = fixture();
  const released: string[] = [];
  test.bounds.arm(7, () => released.push('first'));
  test.bounds.arm(7, () => released.push('second'));
  expect(test.timers.size).toBe(1);
  test.expire();
  expect(released).toEqual(['first']);
});

it('leaves other reads armed when one it never armed settles', () => {
  const test = fixture();
  let released = false;
  test.bounds.arm(7, () => { released = true; });
  test.bounds.settle(8);
  expect(test.timers.size).toBe(1);
  test.expire();
  expect(released).toBe(true);
});

it('drops every armed bound on dispose', () => {
  const test = fixture();
  const released: number[] = [];
  test.bounds.arm(1, () => released.push(1));
  test.bounds.arm(2, () => released.push(2));
  test.bounds.dispose();
  expect(test.timers.size).toBe(0);
  test.expire();
  expect(released).toEqual([]);
});
