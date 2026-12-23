/**
 * The key cap shown over a band control while the Tab-jump modifier is held (ONL-2364).
 *
 * ⚠️ Not a button, and not a press target — it legends a key already held.
 * ⚠️ The key names skip `t()`: they are the legends on the keys, not a sentence.
 */
import type { CSSProperties } from 'react';

import { comboText, type ComboStyle } from '../shortcuts/combo.js';

/** Windows spells Ctrl where the Mac draws ⌘, so its cap is wider (ONL-3187). */
export const CHORD_WIDTH: Record<ComboStyle, number> = { mac: 28, windows: 44 };
export const CHORD_HEIGHT = 18;

const CAP: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  height: CHORD_HEIGHT,
  fontSize: 'var(--text-supporting-size)',
  lineHeight: 1,
  fontWeight: 'var(--font-weight-medium)',
  fontVariantNumeric: 'tabular-nums',
  color: 'var(--color-text-primary)',
  background: 'var(--color-overlay-hover)',
  border: '0.5px solid var(--color-border)',
  borderRadius: 'var(--radius-element)',
  pointerEvents: 'none',
};

export function ChordCap({
  keyLabel,
  keyStyle,
  isShown,
  testId,
}: {
  keyLabel: string;
  keyStyle: ComboStyle;
  isShown: boolean;
  testId: string;
}): React.JSX.Element {
  return (
    <span
      data-testid={testId}
      aria-hidden
      style={{ ...CAP, width: CHORD_WIDTH[keyStyle], visibility: isShown ? 'visible' : 'hidden' }}
    >
      {isShown ? comboText(`mod+${keyLabel}`, keyStyle) : ''}
    </span>
  );
}
