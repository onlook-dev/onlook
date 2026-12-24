import { TAB_SHORTCUTS } from '@studio/events';

import { comboCapsOf, comboText, type ComboStyle } from './combo.js';
import { SHORTCUTS, type ShortcutId } from './registry.js';

/* macOS menu order: ⌃⌥⇧⌘. Windows has its own, which `comboText` owns. */
const MODIFIER_ORDER = ['ctrl', 'alt', 'shift', 'mod'];

/** A registry `keys` string as a menu shows it: `mod+shift+t` is `⇧⌘T` on the Mac and `Ctrl+Shift+T` on Windows. */
export function keysGlyph(keys: string, style: ComboStyle): string {
  if (style === 'windows') return comboText(keys, 'windows');
  const parts = keys.split('+');
  const ordered = [
    ...parts.slice(0, -1).sort((a, b) => MODIFIER_ORDER.indexOf(a) - MODIFIER_ORDER.indexOf(b)),
    ...parts.slice(-1),
  ];
  return comboCapsOf(ordered, 'mac').join('');
}

export const shortcutGlyph = (id: ShortcutId, style: ComboStyle): string => keysGlyph(SHORTCUTS[id].keys, style);

export function tabShortcutGlyph(id: string, style: ComboStyle): string | undefined {
  const keys = TAB_SHORTCUTS.find((shortcut) => shortcut.id === id)?.keys;
  return keys === undefined ? undefined : keysGlyph(keys, style);
}
