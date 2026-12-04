import { expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { FrameLoads } from './loads.js';

function guest(id: number) {
  const events = new EventEmitter();
  let phase: 'live' | 'destroyed' = 'live';
  return {
    events,
    contents: Object.assign(events, { id, isDestroyed: () => phase === 'destroyed' }) as unknown as WebContents,
    close: () => { phase = 'destroyed'; events.emit('destroyed'); },
  };
}

it('Frame load tracking releases exactly its closing owner and its listener', () => {
  const invalidations: number[] = [];
  const loads = new FrameLoads((id) => invalidations.push(id));
  const first = guest(1);
  const second = guest(2);
  loads.observe(first.contents, 'a');
  loads.observe(first.contents, 'a');
  loads.observe(second.contents, 'a');
  expect(loads.size).toBe(2);
  expect(first.events.listenerCount('destroyed')).toBe(1);
  expect(invalidations).toEqual([1, 2]);
  first.close();
  expect(loads.size).toBe(1);
  expect(first.events.listenerCount('destroyed')).toBe(0);
  loads.observe(first.contents, 'b');
  expect(loads.size).toBe(1);
  second.close();
  expect(loads.size).toBe(0);
  expect(invalidations).toEqual([1, 2, 1, 2]);
});

it('Frame load tracking invalidates a changed load without adding listeners or entries', () => {
  const invalidations: number[] = [];
  const loads = new FrameLoads((id) => invalidations.push(id));
  const frame = guest(1);
  loads.observe(frame.contents, 'a');
  loads.observe(frame.contents, 'b');
  loads.observe(frame.contents, 'b');
  expect(loads.size).toBe(1);
  expect(frame.events.listenerCount('destroyed')).toBe(1);
  expect(invalidations).toEqual([1, 1]);
  frame.close();
  expect(loads.size).toBe(0);
});

it('Frame load tracking replaces a reused id without letting the old owner retire the new one', () => {
  const invalidations: number[] = [];
  const loads = new FrameLoads((id) => invalidations.push(id));
  const old = guest(1);
  const current = guest(1);
  loads.observe(old.contents, 'a');
  loads.observe(current.contents, 'a');
  expect(loads.size).toBe(1);
  expect(old.events.listenerCount('destroyed')).toBe(0);
  expect(current.events.listenerCount('destroyed')).toBe(1);
  expect(invalidations).toEqual([1, 1]);
  old.close();
  expect(loads.size).toBe(1);
  expect(invalidations).toEqual([1, 1]);
  current.close();
  expect(loads.size).toBe(0);
  expect(invalidations).toEqual([1, 1, 1]);
});
