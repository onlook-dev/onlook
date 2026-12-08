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
  it('aligns the title and tabular reading without a status dot or reserved space', () => {
    const markup = renderToStaticMarkup(<UsageTooltipBody title="Context window" detail="Context reading" />);
    expect(markup).not.toContain('<svg');
    expect(markup).not.toContain('position:absolute');
    expect(markup).not.toContain('padding-left');
    expect(markup).toContain('font-variant-numeric:tabular-nums');
  });
  it('trims the context block to its cap height and reads title over detail', () => {
    const markup = renderToStaticMarkup(<UsageTooltipBody title="Context almost full" detail="92% used · 184k of 200k tokens" consequence="Advice" />);
    expect(markup).toContain('studio-usage-context');
    expect(markup).toContain('data-color="primary"');
    expect(markup).toContain('data-color="secondary"');
  });
  it('opens already settled, with the menu and row entrances unchanged', () => {
    const markup = renderToStaticMarkup(<UsageMeter {...PROPS} percent={92} tooltipConsequence="Advice" limits={[{ id: 'session', label: 'Session', percentLabel: '32%', resetLabel: '', percent: 32 }]} />);
    expect(markup).not.toContain('data-entering=""');
    expect(markup).not.toContain('data-previous=""');
    expect(markup).toContain('transform: translateY(var(--spacing-1)) scale(.95)');
    expect(markup).toContain('grid-template-rows var(--duration-fast-max) var(--ease-standard)');
  });
  for (const percent of [0, 40, 70, 85, 90, 100]) {
    it(`keeps the ring neutral and the context dot-free at ${percent}%`, () => {
      const ring = renderToStaticMarkup(<UsageMeter {...PROPS} percent={percent} />);
      const tooltip = renderToStaticMarkup(<UsageTooltipBody title="Context window" detail="Context reading" />);
      expect(ring).toContain('stroke="var(--color-icon-secondary)"');
      expect(tooltip).not.toContain('<svg');
      expect(ring + tooltip).not.toContain('--color-warning');
      expect(ring + tooltip).not.toContain('--color-error');
    });
  }
});
