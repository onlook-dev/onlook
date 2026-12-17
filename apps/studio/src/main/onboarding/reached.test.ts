import { expect, it } from 'bun:test';
import { setupState } from './reached.js';

it('tells a launch that has not read the session yet from one never set up (ONL-3671)', () => {
  expect(setupState(false, true, true)).toBe('not-set-up');
  expect(setupState(true, false, false)).toBe('signed-out');
  expect(setupState(true, true, false)).toBe('session-pending');
  expect(setupState(true, true, true)).toBe('ready');
});
