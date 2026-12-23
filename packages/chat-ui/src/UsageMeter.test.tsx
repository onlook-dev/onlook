import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { UsageBody, UsageMeter, UsageTooltipBody, type UsageMeterProps } from './UsageMeter.js';

const PROPS: UsageMeterProps = {
  percent: 0, label: 'Context and plan usage', tooltipTitle: 'Context window', tooltipDetail: 'Context reading',
  limitsTitle: 'Plan usage limits', limits: [],
};
const LIMITS = [{ id: 'session', label: 'Session quota', percentLabel: '32%', resetLabel: '', percent: 32 }];
const BODY = { title: 'Context window', detail: 'Context reading', limitsTitle: 'Plan usage limits', limits: LIMITS };

describe('neutral context usage', () => {
  it('uses inherited menu tokens rather than compact tooltip overrides', () => {
    const markup = renderToStaticMarkup(<UsageMeter {...PROPS} />);
    for (const token of ['--text-body-size', '--spacing-1', '--spacing-2', '--radius-container']) {
      expect(markup).toContain(`${token}: inherit;`);
    }
  });
  it('carries no status dot and no space reserved for one', () => {
    const markup = renderToStaticMarkup(<UsageTooltipBody title="Context almost full" detail="92% used · 184k of 200k tokens" />);
    expect(markup).not.toContain('<svg');
    expect(markup).not.toContain('position:absolute');
    expect(markup).toContain('data-color="secondary"');
  });
  it('renders the initial usage surface without transition markers or entrance styles', () => {
    const markup = renderToStaticMarkup(<UsageMeter {...PROPS} percent={92} limits={LIMITS} />);
    expect(markup).toContain('studio-usage-context');
    expect(markup).toContain('.studio-usage-context .studio-usage-fade > span { text-box: trim-both cap alphabetic; }');
    expect(markup).not.toContain('data-entering=""');
    expect(markup).not.toContain('data-previous=""');
    expect(markup).not.toContain('data-usage-surface="active"');
    expect(markup).not.toContain('data-staging=""');
    expect(markup).not.toContain('@starting-style');
    expect(markup).toContain('grid-template-rows var(--duration-medium-min) var(--ease-standard)');
    expect(markup).toContain('padding-top var(--duration-medium-min) var(--ease-standard)');
  });
  it('suppresses supplied limits when there is no signed-in account, but not for unscoped usage', () => {
    expect(renderToStaticMarkup(<UsageBody {...BODY} />)).toContain('Session quota');
    expect(renderToStaticMarkup(<UsageBody {...BODY} account="first" />)).toContain('Session quota');
    expect(renderToStaticMarkup(<UsageBody {...BODY} account={null} />)).not.toContain('Session quota');
  });
  it('blocks replay of the panel that contains signed-in usage values', () => {
    const markup = renderToStaticMarkup(<UsageBody {...BODY} account="first" />);
    expect(markup).toMatch(/data-usage-surface="rest"[^>]*data-replay-block=""/u);
  });
  it('leaves the context block dot-free', () => {
    expect(renderToStaticMarkup(<UsageTooltipBody title="Context window" detail="Context reading" />)).not.toContain('<svg');
  });
  it('shows only a title and reading in the warning context block', () => {
    const markup = renderToStaticMarkup(<UsageTooltipBody title="Context filling up" detail="78% used" />);
    expect(markup.match(/data-type=/gu)).toHaveLength(2);
    expect(markup).toContain('Context filling up');
    expect(markup).toContain('78% used');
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
