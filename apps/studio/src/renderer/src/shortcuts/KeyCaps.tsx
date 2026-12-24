import type { CSSProperties } from 'react';

import { comboCaps, type ComboStyle } from './combo.js';
import { keyStyle } from './keyStyle.js';

const ROW: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 'var(--spacing-1)',
  flexShrink: 0,
};

/* `Kbd`'s own token names, its raised bottom edge included, so a surface that re-points them restyles these caps too (ONL-3187). */
const CAP: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  minWidth: 'var(--spacing-5)',
  height: 'var(--spacing-5)',
  paddingInline: 'var(--spacing-1)',
  borderRadius: 'var(--radius-inner)',
  borderBottomWidth: '2px',
  borderBottomStyle: 'solid',
  borderBottomColor: 'var(--color-border-emphasized)',
  backgroundColor: 'var(--color-neutral)',
  color: 'var(--color-text-secondary)',
  fontFamily: 'var(--font-family-body)',
  fontSize: 'var(--text-supporting-size)',
  fontWeight: 'var(--font-weight-medium)',
  lineHeight: 'var(--text-supporting-leading)',
  userSelect: 'none',
};

/* A glyph cap announces as nothing, so the accessible name spells the keys instead. */
const SPOKEN: Record<string, string> = { ctrl: 'Control', shift: 'Shift', alt: 'Alt', backspace: 'Backspace', tab: 'Tab', plus: 'Plus' };
const MOD_SPOKEN: Record<ComboStyle, string> = { mac: 'Command', windows: 'Control' };

/**
 * One combo in `Kbd` notation, drawn as this platform's key caps. Astryx's `Kbd` spells `mod`
 * per platform but draws ⇧ ⌥ ⌃ ⌫ on every one, with no prop for them (ONL-3187).
 */
export function KeyCaps({ keys }: { keys: string }): React.JSX.Element {
  const style = keyStyle();
  const caps = comboCaps(keys, style);
  const spoken = keys
    .split('+')
    .map((key) => (key === 'mod' ? MOD_SPOKEN[style] : (SPOKEN[key] ?? key.toUpperCase())))
    .join(' + ');
  return (
    <span role="img" aria-label={spoken} style={ROW}>
      {caps.map((cap, index) => (
        <kbd key={`${cap}-${String(index)}`} aria-hidden="true" style={CAP}>
          {cap}
        </kbd>
      ))}
    </span>
  );
}
