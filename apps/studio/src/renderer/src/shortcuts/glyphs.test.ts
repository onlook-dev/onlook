import { describe, expect, it } from 'bun:test';
import { TAB_SHORTCUTS } from '@studio/events';

import { DELETE_KEYS, PASTE_KEYS } from '../canvas/shortcutKeys.js';
import { keysGlyph, shortcutGlyph, tabShortcutGlyph } from './glyphs.js';
import { SHORTCUTS, type ShortcutId } from './registry.js';

describe('a registry key string as a menu shows it', () => {
  it('puts the modifiers in the macOS order before the key', () => {
    expect(keysGlyph('mod+shift+t', 'mac')).toBe('⇧⌘T');
    expect(keysGlyph('mod+d', 'mac')).toBe('⌘D');
  });

  it('leaves a bare punctuation key as it is', () => {
    expect(keysGlyph(']', 'mac')).toBe(']');
  });

  it('spells the keys out, in Windows order, where the keys are named', () => {
    expect(keysGlyph('mod+shift+t', 'windows')).toBe('Ctrl+Shift+T');
    expect(keysGlyph('mod+d', 'windows')).toBe('Ctrl+D');
    expect(keysGlyph(']', 'windows')).toBe(']');
  });
});

/* Pinned, because the Mac must draw exactly what it drew before ONL-3187 gave the formatters a style. */
describe('what the Mac draws', () => {
  const MAC: Record<string, string> = {
    'ui.toggle-chrome': '⌘.',
    'ui.toggle-chrome-alt': '⌘\\',
    'ui.nav-back': '⌘[',
    'ui.nav-forward': '⌘]',
    'canvas.tool-select': 'V',
    'canvas.tool-pan': 'H',
    'canvas.tool-frame': 'B',
    'canvas.tool-section': '⇧S',
    'canvas.tool-text': 'T',
    'canvas.tool-artifact': 'A',
    'canvas.place-image': '⇧⌘K',
    'canvas.mode-design': 'D',
    'canvas.mode-interact': 'P',
    'canvas.bring-to-front': ']',
    'canvas.send-to-back': '[',
    'canvas.reload-frames': 'R',
    'canvas.duplicate-frame': '⌘D',
    'canvas.undo': '⌘Z',
    'canvas.redo': '⇧⌘Z',
    'canvas.zoom-in-alt': '⇧=',
    'canvas.zoom-out-alt': '⇧-',
    'canvas.zoom-fit': '⇧1',
    'canvas.zoom-selection': '⇧2',
    'canvas.zoom-actual-alt': '⇧0',
    'tips.toggle': '⌘/',
  };

  it('covers every shortcut in the registry, so a new one is pinned too', () => {
    expect(Object.keys(MAC).sort()).toEqual(Object.keys(SHORTCUTS).sort());
  });

  for (const [id, glyph] of Object.entries(MAC)) {
    it(`draws ${id} as ${glyph}`, () => {
      expect(shortcutGlyph(id as ShortcutId, 'mac')).toBe(glyph);
    });
  }

  it('draws the paste and delete hints the canvas menus write themselves', () => {
    expect(keysGlyph(PASTE_KEYS, 'mac')).toBe('⌘V');
    expect(keysGlyph(DELETE_KEYS, 'mac')).toBe('⌫');
  });

  it('draws the tab chords the new-tab menu shows', () => {
    expect(tabShortcutGlyph('tabs.new', 'mac')).toBe('⌘T');
    expect(tabShortcutGlyph('tabs.reopen', 'mac')).toBe('⇧⌘T');
  });

  /* No surface draws it, so the pin is what stops the key sliding back to the raw notation word. */
  it('draws a chord whose own key is a named one, not only its modifiers', () => {
    expect(tabShortcutGlyph('tabs.cycle', 'mac')).toBe('⌃⇥');
    expect(tabShortcutGlyph('tabs.cycle', 'windows')).toBe('Ctrl+Tab');
  });
});

describe('a tab chord', () => {
  it('names its keys where the keys are named', () => {
    expect(tabShortcutGlyph('tabs.new', 'windows')).toBe('Ctrl+T');
    expect(tabShortcutGlyph('tabs.reopen', 'windows')).toBe('Ctrl+Shift+T');
  });

  it('is undefined for an id no shortcut carries', () => {
    expect(tabShortcutGlyph('tabs.nothing', 'mac')).toBeUndefined();
    expect(TAB_SHORTCUTS.some((shortcut) => shortcut.id === 'tabs.nothing')).toBe(false);
  });
});
