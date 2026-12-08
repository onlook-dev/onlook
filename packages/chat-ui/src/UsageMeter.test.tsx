import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { UsageMeter, UsageTooltipBody, type UsageMeterProps } from './UsageMeter.js';

const PROPS: UsageMeterProps = {
  percent: 0, label: 'Context and plan usage', tooltipTitle: 'Context window', tooltipDetail: 'Context reading',
  contextTitle: 'Context window', contextDetail: 'Context reading', limitsTitle: 'Plan usage limits', limits: [],
};

describe('neutral context usage', () => {
  it('uses inherited menu tokens rather than compact tooltip overrides', () => {
    const markup = renderToStaticMarkup(<UsageMeter {...PROPS} />);
    for (const token of ['--text-body-size', '--spacing-1', '--spacing-2', '--radius-container']) {
      expect(markup).toContain(`${token}: inherit;`);
    }
  });
  it('hangs the status dot in padding without indenting the reading', () => {
    const markup = renderToStaticMarkup(<UsageTooltipBody title="Context window" detail="Context reading" />);
    expect(markup).toContain('left:calc(-1 * var(--spacing-3))');
    expect(markup).not.toContain('grid-column');
    expect(markup).toContain('font-variant-numeric:tabular-nums');
  });
  for (const percent of [0, 40, 70, 85, 90, 100]) {
    it(`keeps the ring and tooltip dot neutral at ${percent}%`, () => {
      const ring = renderToStaticMarkup(<UsageMeter {...PROPS} percent={percent} />);
      const tooltip = renderToStaticMarkup(<UsageTooltipBody title="Context window" detail="Context reading" />);
      expect(ring).toContain('stroke="var(--color-icon-secondary)"');
      expect(tooltip).toContain('fill="var(--color-icon-secondary)"');
      expect(ring + tooltip).not.toContain('--color-warning');
      expect(ring + tooltip).not.toContain('--color-error');
    });
  }
});
