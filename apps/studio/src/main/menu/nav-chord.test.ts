import { describe, expect, it } from 'bun:test';
import { navDeltaForInput } from './nav-chord.js';

const key = (k: string, extra: Partial<{ meta: boolean; control: boolean; alt: boolean; shift: boolean; type: string }> = {}) =>
  ({ type: 'keyDown', key: k, meta: false, control: false, alt: false, shift: false, ...extra }) as Parameters<typeof navDeltaForInput>[0];

describe('the back and forward chords', () => {
  it('are ⌘[ and ⌘] on macOS', () => {
    expect(navDeltaForInput(key('[', { meta: true }), true)).toBe(-1);
    expect(navDeltaForInput(key(']', { meta: true }), true)).toBe(1);
    expect(navDeltaForInput(key('[', { control: true }), true)).toBeUndefined();
  });

  it('are Ctrl+[ and Ctrl+] elsewhere', () => {
    expect(navDeltaForInput(key('[', { control: true }), false)).toBe(-1);
    expect(navDeltaForInput(key(']', { meta: true }), false)).toBeUndefined();
  });

  it('ignore other modifiers, other keys and key-up', () => {
    expect(navDeltaForInput(key('[', { meta: true, shift: true }), true)).toBeUndefined();
    expect(navDeltaForInput(key('p', { meta: true }), true)).toBeUndefined();
    expect(navDeltaForInput(key('[', { meta: true, type: 'keyUp' }), true)).toBeUndefined();
  });
});
