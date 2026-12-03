import { expect, it } from 'bun:test';
import { tabOnScreen, tabShown } from './on-screen.js';

it('puts a tab on screen only while it is the active tab of the focused window, or the gate pins it (ONL-2960)', () => {
  expect(tabOnScreen({ isActive: true, isWindowFocused: true, isPinned: false })).toBe(true);
  expect(tabOnScreen({ isActive: true, isWindowFocused: false, isPinned: false })).toBe(false);
  expect(tabOnScreen({ isActive: false, isWindowFocused: true, isPinned: false })).toBe(false);
  expect(tabOnScreen({ isActive: false, isWindowFocused: false, isPinned: true })).toBe(true);
});

it('keeps the active tab drawn while its window loses focus, and only the background tab undrawn (ONL-3440)', () => {
  expect(tabShown({ isActive: true, isPinned: false })).toBe(true);
  expect(tabShown({ isActive: false, isPinned: false })).toBe(false);
  expect(tabShown({ isActive: false, isPinned: true })).toBe(true);
});
