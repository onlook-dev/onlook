import { expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { COMPACT_ACTION_MIN } from './coverState.js';

const styles = readFileSync(new URL('./frame.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

function bandBody(condition: string): string {
  const head = `@container ${condition} {`;
  const start = styles.indexOf(head);
  if (start === -1) throw new Error(`no band for ${condition}`);
  let depth = 0;
  for (let index = start + head.length - 1; index < styles.length; index += 1) {
    if (styles[index] === '{') depth += 1;
    else if (styles[index] === '}') {
      depth -= 1;
      if (depth === 0) return styles.slice(start + head.length, index);
    }
  }
  throw new Error(`unterminated band for ${condition}`);
}

/** Every rule a band carries, not only the ones that hide something. */
function band(condition: string): Record<string, string> {
  return Object.fromEntries([...bandBody(condition).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectors, declarations]) => [
    selectors.split(',').map((selector) => selector.trim()).join(', '),
    declarations.replace(/\s+/gu, ' ').trim(),
  ]));
}

it('reads every band off one padding, which is also the floors’ offset (ONL-3415)', () => {
  // The queries below measure the padded box, so 64×12 there is 96×44 on screen only while the padding is one token on all four sides.
  expect(styles.match(/\.frame-failure \{([^}]+)\}/)?.[1]).toContain('padding: var(--spacing-4);');
  expect(COMPACT_ACTION_MIN).toEqual({ width: 96, height: 44 });
});

it('leaves the covers beside recovery shedding in their own order (ONL-3415)', () => {
  expect(band('(max-width: 260px) or (max-height: 220px)')).toEqual({ '.frame-failure-detail': 'display: none;' });
  expect(band('(max-width: 180px) or (max-height: 140px)')).toEqual({ '.frame-failure:not(.frame-failure-recovery) .frame-failure-action': 'display: none;' });
  expect(band('(max-width: 110px) or (max-height: 84px)')).toEqual({
    '.frame-failure-title': 'display: none;',
    '.frame-failure-recovery:has(.frame-failure-action-idle) .frame-failure-glyph': 'display: grid;',
    '.frame-failure-recovery .frame-failure-action-idle': 'display: none;',
    '.frame-failure-recovery .frame-failure-card': 'margin: calc(var(--spacing-1) - var(--spacing-4));',
  });
});

it('keeps a recovery cover’s action down to the floor its covers share (ONL-3415)', () => {
  expect(band('((max-width: 180px) or (max-height: 140px)) and (width >= 64px) and (height >= 12px)')).toEqual({
    '.frame-failure-recovery .frame-failure-card > [role="alert"], .frame-failure-recovery .frame-failure-action > :first-child:not(:last-child)': 'display: none;',
  });
  expect(band('(width < 64px) or (height < 12px)')).toEqual({
    '.frame-failure-recovery .frame-failure-action': 'display: none;',
    '.frame-failure-recovery .frame-failure-glyph': 'display: grid;',
  });
});
