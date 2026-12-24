/** The glyphs ONL-3187 bans off the Mac, written out rather than read from the formatters they check. */
const MAC_GLYPHS = '⌘⇧⌥⌃⌫⇥';

/** Every banned glyph the text holds, so a failure names which leaked. */
export function macGlyphsIn(text: string): string[] {
  return [...text].filter((character) => MAC_GLYPHS.includes(character));
}
