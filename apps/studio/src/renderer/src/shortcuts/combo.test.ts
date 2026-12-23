import { describe, expect, it } from 'bun:test';
import { TAB_SHORTCUTS } from '@studio/events';

import { HOTKEYS } from '../tips/hotkeys.js';
import { comboCaps, comboText, DELETE_KEYS, PASTE_KEYS } from './combo.js';
import { keyStyleFor } from './keyStyle.js';
import { SHORTCUTS } from './registry.js';

describe('a chord written as text', () => {
  it('runs glyphs together on the Mac', () => {
    expect(comboText('mod+shift+t', 'mac')).toBe('⌘⇧T');
  });

  it('spells each key out on Windows, joined by plus signs', () => {
    expect(comboText('mod+shift+t', 'windows')).toBe('Ctrl+Shift+T');
    expect(comboText('mod+,', 'windows')).toBe('Ctrl+,');
    expect(comboText('mod+=', 'windows')).toBe('Ctrl+=');
    expect(comboText('f11', 'windows')).toBe('F11');
  });

  it('puts Windows modifiers in its own order, Ctrl first', () => {
    expect(comboText('shift+mod+z', 'windows')).toBe('Ctrl+Shift+Z');
  });

  it('names the delete key rather than drawing its glyph', () => {
    expect(comboText(DELETE_KEYS, 'mac')).toBe('⌫');
    expect(comboText(DELETE_KEYS, 'windows')).toBe('Backspace');
  });
});

describe('a chord split into the caps a surface draws', () => {
  it('draws the Mac glyphs in the order the chord was declared', () => {
    expect(comboCaps('mod+shift+k', 'mac')).toEqual(['⌘', '⇧', 'K']);
    expect(comboCaps('alt', 'mac')).toEqual(['⌥']);
  });

  it('spells each cap on Windows, Ctrl first', () => {
    expect(comboCaps('mod+shift+k', 'windows')).toEqual(['Ctrl', 'Shift', 'K']);
    expect(comboCaps('shift+mod+z', 'windows')).toEqual(['Ctrl', 'Shift', 'Z']);
    expect(comboCaps('alt', 'windows')).toEqual(['Alt']);
  });
});

describe('which style a platform draws', () => {
  it('draws glyphs only where the window buttons lead, as only the Mac puts them', () => {
    expect(keyStyleFor('leading')).toBe('mac');
    expect(keyStyleFor(undefined)).toBe('mac');
  });

  it('names the keys on Windows and anywhere else', () => {
    expect(keyStyleFor('trailing')).toBe('windows');
    expect(keyStyleFor('none')).toBe('windows');
  });
});

/* The glyphs ONL-3187 bans off the Mac, written out rather than read from the formatter they test. */
const MAC_GLYPHS = new Set(['⌘', '⇧', '⌥', '⌃', '⌫']);

const DRAWN_KEYS: readonly string[] = [
  ...Object.values(SHORTCUTS).map((entry) => entry.keys),
  ...TAB_SHORTCUTS.map((shortcut) => shortcut.keys),
  ...HOTKEYS.flatMap((group) => group.rows.flatMap((row) => row.combos)),
  DELETE_KEYS,
  PASTE_KEYS,
];

describe('every chord the app draws', () => {
  it('is gathered from the registries the surfaces read, not a hand-kept list', () => {
    expect(new Set(DRAWN_KEYS).size).toBeGreaterThan(30);
  });

  for (const keys of new Set(DRAWN_KEYS)) {
    it(`spells ${keys} on Windows with no Mac glyph`, () => {
      const drawn = [...comboCaps(keys, 'windows'), comboText(keys, 'windows')].join('');
      expect([...drawn].filter((character) => MAC_GLYPHS.has(character))).toEqual([]);
    });
  }
});
