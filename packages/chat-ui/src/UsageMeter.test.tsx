import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { UsageMeter, UsageTooltipBody, type UsageMeterProps } from './UsageMeter.js';

const PROPS: UsageMeterProps = {
  percent: 0, label: 'Context and plan usage', tooltipTitle: 'Context window', tooltipDetail: 'Context reading',
  contextTitle: 'Context window', contextDetail: 'Context reading', limitsTitle: 'Plan usage limits', limits: [],
};

describe('neutral context usage', () => {
  for (const percent of [0, 40, 70, 85, 90, 100]) {
    it(`keeps the ring and tooltip dot neutral at ${percent}%`, () => {
      const ring = renderToStaticMarkup(<UsageMeter {...PROPS} percent={percent} />);
      const tooltip = renderToStaticMarkup(<UsageTooltipBody percent={percent} title="Context window" detail="Context reading" />);
      expect(ring).toContain('stroke="var(--color-icon-secondary)"');
      expect(tooltip).toContain('fill="var(--color-icon-secondary)"');
      expect(ring + tooltip).not.toContain('--color-warning');
      expect(ring + tooltip).not.toContain('--color-error');
    });
  }
});
