import { expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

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

function hidden(condition: string): string[] {
  return [...bandBody(condition).matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, , declarations]) => declarations.includes('display: none'))
    .flatMap(([, selectors]) => selectors.split(',').map((selector) => selector.trim()));
}

it('reads every band off the padded box, so one padding moves them all (ONL-3415)', () => {
  expect(styles.match(/\.frame-failure \{([^}]+)\}/)?.[1]).toContain('padding: var(--spacing-4)');
});

it('leaves the covers beside recovery shedding in their own order (ONL-3415)', () => {
  expect(hidden('(max-width: 260px) or (max-height: 220px)')).toEqual(['.frame-failure-detail']);
  expect(hidden('(max-width: 180px) or (max-height: 140px)')).toEqual(['.frame-failure:not(.frame-failure-recovery) .frame-failure-action']);
  expect(hidden('(max-width: 110px) or (max-height: 84px)')).toEqual(['.frame-failure-title']);
});

it('keeps a recovery cover’s action down to its own floor (ONL-3415)', () => {
  expect(hidden('((max-width: 180px) or (max-height: 140px)) and (width > 64px) and (height > 12px)')).toEqual([
    '.frame-failure-recovery .frame-failure-glyph',
    '.frame-failure-recovery .frame-failure-card > [role="alert"]',
    '.frame-failure-recovery .frame-failure-action > :first-child:not(:last-child)',
  ]);
  expect(hidden('(max-width: 64px) or (max-height: 12px)')).toEqual(['.frame-failure-recovery .frame-failure-action']);
});
