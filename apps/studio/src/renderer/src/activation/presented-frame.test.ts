import '../testing/dom.js';
import { afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test';
import { installBridge } from '../testing/bridge.js';
import { observePresentedFrame } from './presented-frame.js';

let callbacks: Map<number, FrameRequestCallback>;
let stop: (() => void) | undefined;
let restore: () => void;
const presented = mock();

beforeEach(() => {
  callbacks = new Map();
  let version = 0;
  const request = spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => {
    callbacks.set(++version, callback);
    return version;
  });
  const cancel = spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(frame => { callbacks.delete(frame); });
  presented.mockClear();
  installBridge({ tabPresented: presented });
  restore = () => { request.mockRestore(); cancel.mockRestore(); };
});

afterEach(() => {
  stop?.();
  stop = undefined;
  restore();
});

function frame(): void {
  const pending = [...callbacks.values()];
  callbacks.clear();
  for (const callback of pending) callback(16);
}

it('reports a committed screen only after its layout and paint opportunities, without a timer', () => {
  stop = observePresentedFrame();
  expect(presented).not.toHaveBeenCalled();
  frame();
  expect(presented).not.toHaveBeenCalled();
  frame();
  expect(presented).toHaveBeenCalledTimes(1);
  expect(callbacks.size).toBe(0);
  frame();
  expect(presented).toHaveBeenCalledTimes(1);
});

it('supersedes a pending visibility run and ignores its queued callback', () => {
  stop = observePresentedFrame();
  frame();
  const stale = [...callbacks.values()][0]!;
  document.dispatchEvent(new Event('visibilitychange'));
  stale(16);
  expect(presented).not.toHaveBeenCalled();
  frame();
  expect(presented).not.toHaveBeenCalled();
  frame();
  expect(presented).toHaveBeenCalledTimes(1);
});

it('cancels mid-flight and removes the visibility listener when its screen leaves', () => {
  stop = observePresentedFrame();
  frame();
  const stale = [...callbacks.values()][0]!;
  stop();
  stale(16);
  document.dispatchEvent(new Event('visibilitychange'));
  frame();
  expect(presented).not.toHaveBeenCalled();
  expect(callbacks.size).toBe(0);
});
