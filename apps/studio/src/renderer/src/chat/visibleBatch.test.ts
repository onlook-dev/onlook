import { expect, it } from 'bun:test';
import { visibleBatch } from './visibleBatch.js';

function fixture(initiallyHidden = false) {
  let hidden = initiallyHidden;
  let next = 0;
  const frames = new Map<number, () => void>();
  const timers = new Map<ReturnType<typeof setTimeout>, () => void>();
  let flushes = 0;
  const batch = visibleBatch({
    hidden: () => hidden,
    request: callback => { frames.set(++next, callback); return next; },
    cancel: id => { frames.delete(id); },
    delay: callback => { const id = ++next as unknown as ReturnType<typeof setTimeout>; timers.set(id, callback); return id; },
    clear: id => { timers.delete(id); },
  }, () => { flushes += 1; });
  return {
    batch, frames, timers,
    flushes: () => flushes,
    hide(value: boolean) { hidden = value; batch.visibilityChanged(); },
    tick() { for (const callback of [...frames.values(), ...timers.values()]) callback(); },
  };
}

it('never schedules or flushes a hidden tab and catches up once on visibility', () => {
  const test = fixture(true);
  for (let event = 0; event < 1500; event += 1) test.batch.schedule();
  test.tick();
  expect(test.frames.size + test.timers.size).toBe(0);
  expect(test.flushes()).toBe(0);
  test.hide(false);
  test.tick();
  expect(test.flushes()).toBe(1);
});

it('cancels both schedules when hidden and ignores callbacks from a previous owner', () => {
  const test = fixture();
  test.batch.schedule();
  const stale = [...test.frames.values(), ...test.timers.values()];
  test.hide(true);
  stale.forEach(callback => callback());
  expect(test.flushes()).toBe(0);
  test.hide(false);
  stale.forEach(callback => callback());
  expect(test.flushes()).toBe(0);
  test.tick();
  expect(test.flushes()).toBe(1);
});

it('retains the visible timer fallback but disposes pending work permanently', () => {
  const test = fixture();
  test.batch.schedule();
  [...test.timers.values()][0]!();
  expect(test.flushes()).toBe(1);
  test.batch.schedule();
  const stale = [...test.frames.values(), ...test.timers.values()];
  test.batch.dispose();
  test.batch.schedule();
  test.hide(false);
  stale.forEach(callback => callback());
  expect(test.flushes()).toBe(1);
  expect(test.frames.size + test.timers.size).toBe(0);
});
