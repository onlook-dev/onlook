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
  it('carries no status dot and no space reserved for one', () => {
    const markup = renderToStaticMarkup(<UsageTooltipBody title="Context almost full" detail="92% used · 184k of 200k tokens" consequence="Advice" />);
    expect(markup).not.toContain('<svg');
    expect(markup).not.toContain('position:absolute');
    expect(markup).toContain('data-color="secondary"');
  });
  it('trims the context block to its cap height, and nothing else in the menu', () => {
    const markup = renderToStaticMarkup(<UsageMeter {...PROPS} percent={92} tooltipConsequence="Advice" limits={[{ id: 'session', label: 'Session', percentLabel: '32%', resetLabel: '', percent: 32 }]} />);
    expect(markup).toContain('studio-usage-context');
    expect(markup).toContain('.studio-usage-context .studio-usage-fade > span { text-box: trim-both cap alphabetic; }');
    expect(markup).not.toContain('data-entering=""');
    expect(markup).not.toContain('data-previous=""');
    expect(markup).toContain('transform: translateY(var(--spacing-1)) scale(.95)');
  });
  it('leaves the context block dot-free', () => {
    expect(renderToStaticMarkup(<UsageTooltipBody title="Context window" detail="Context reading" />)).not.toContain('<svg');
  });
  for (const percent of [0, 40, 70, 85, 90, 100]) {
    it(`keeps the ring neutral at ${percent}%`, () => {
      const ring = renderToStaticMarkup(<UsageMeter {...PROPS} percent={percent} />);
      expect(ring).toContain('stroke="var(--color-icon-secondary)"');
      expect(ring).not.toContain('--color-warning');
      expect(ring).not.toContain('--color-error');
    });
  }
});
