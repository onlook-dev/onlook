import type { CSSProperties } from 'react';

/* 1.8cap draws a mark 1.2 capitals tall; no auto block margins, which pin an oversized glyph to its slot's top (ONL-2744). */
export const CAP_GLYPH = {
  display: 'block', alignSelf: 'center',
  width: 'calc(1cap * 1.8)', height: 'calc(1cap * 1.8)',
} as const satisfies CSSProperties;

/** The same ratio inside a `Button`, whose icon slot forces a 16px font that `1cap` would otherwise measure (ONL-3069). */
export const CAP_GLYPH_ON_LABEL = {
  ...CAP_GLYPH, fontSize: 'var(--text-label-size)',
} as const satisfies CSSProperties;
