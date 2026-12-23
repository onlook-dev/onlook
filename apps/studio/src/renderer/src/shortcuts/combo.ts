const GLYPH: Record<string, string> = { mod: '⌘', shift: '⇧', alt: '⌥', ctrl: '⌃', backspace: '⌫', plus: '+' };

const WORD: Record<string, string> = { mod: 'Ctrl', ctrl: 'Ctrl', shift: 'Shift', alt: 'Alt', backspace: 'Backspace', plus: 'Plus' };

/** Windows writes Ctrl, then Alt, then Shift, whatever order the chord was declared in. */
const WINDOWS_MODIFIER_ORDER = ['mod', 'ctrl', 'alt', 'shift'] as const;

/** The clipboard's own paste, which no Studio shortcut binds. */
export const PASTE_KEYS = 'mod+v';

/** React Flow's default `deleteKeyCode`, which no Studio shortcut binds. */
export const DELETE_KEYS = 'backspace';

/** `mac` draws glyphs run together; `windows` spells each key, joined by `+`, as Windows menus do. */
export type ComboStyle = 'mac' | 'windows';

/** One combo in `Kbd` notation, split into the caps a surface draws. */
export function comboCaps(keys: string, style: ComboStyle): string[] {
  const parts = keys.split('+');
  if (style === 'mac') return parts.map((key) => GLYPH[key] ?? key.toUpperCase());
  const modifiers = WINDOWS_MODIFIER_ORDER.filter((modifier) => parts.includes(modifier));
  const rest = parts.filter((part) => !(WINDOWS_MODIFIER_ORDER as readonly string[]).includes(part));
  // `mod` and `ctrl` are both Ctrl, so a chord naming each would spell it twice.
  return [...new Set([...modifiers, ...rest].map((key) => WORD[key] ?? key.toUpperCase()))];
}

/** The same combo as one run of text, for a row that shows its key as text rather than as caps (ONL-2563). */
export function comboText(keys: string, style: ComboStyle): string {
  return comboCaps(keys, style).join(style === 'mac' ? '' : '+');
}
