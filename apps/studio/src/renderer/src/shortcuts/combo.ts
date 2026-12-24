const GLYPH: Record<string, string> = { mod: '⌘', shift: '⇧', alt: '⌥', ctrl: '⌃', backspace: '⌫', tab: '⇥', plus: '+' };

const WORD: Record<string, string> = { mod: 'Ctrl', ctrl: 'Ctrl', shift: 'Shift', alt: 'Alt', backspace: 'Backspace', tab: 'Tab', plus: 'Plus' };

/** Windows writes Ctrl, then Alt, then Shift, whatever order the chord was declared in. */
const WINDOWS_MODIFIER_ORDER = ['mod', 'ctrl', 'alt', 'shift'] as const;

/** `mac` draws glyphs run together; `windows` spells each key, joined by `+`, as Windows menus do. */
export type ComboStyle = 'mac' | 'windows';

/** The caps for parts already in the order they are drawn, for a caller holding its own order (ONL-3187). */
export function comboCapsOf(parts: readonly string[], style: ComboStyle): string[] {
  if (style === 'mac') return parts.map((key) => GLYPH[key] ?? key.toUpperCase());
  const modifiers = WINDOWS_MODIFIER_ORDER.filter((modifier) => parts.includes(modifier));
  const rest = parts.filter((part) => !(WINDOWS_MODIFIER_ORDER as readonly string[]).includes(part));
  // `mod` and `ctrl` are both Ctrl, so a chord naming each would spell it twice.
  return [...new Set([...modifiers, ...rest].map((key) => WORD[key] ?? key.toUpperCase()))];
}

/** One combo in `Kbd` notation, split into the caps a surface draws. */
export function comboCaps(keys: string, style: ComboStyle): string[] {
  return comboCapsOf(keys.split('+'), style);
}

/** The same combo as one run of text, for a row that shows its key as text rather than as caps (ONL-2563). */
export function comboText(keys: string, style: ComboStyle): string {
  return comboCaps(keys, style).join(style === 'mac' ? '' : '+');
}
