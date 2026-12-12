import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MAX_PROJECT_TABS } from '@studio/events';
import { t } from '@studio/i18n';
import { OpenRefusalDialog } from './OpenRefusalDialog.js';

describe('opening a project is refused', () => {
  it('stays closed without a refusal', () => {
    expect(renderToStaticMarkup(<OpenRefusalDialog reason={null} isInline onDismiss={() => {}} />)).toBe('');
  });

  const openFailureTitle = t('projects.open.title');
  for (const [reason, title, body] of [
    ['at-limit', 'Project tab limit reached', t('tabs.newAtLimit', { max: MAX_PROJECT_TABS })],
    ['unknown-project', openFailureTitle, t('projects.open.unknown')],
    ['workspace-missing', openFailureTitle, t('projects.open.missing')],
    ['removing', openFailureTitle, t('projects.open.removing')],
    ['failed', openFailureTitle, t('projects.open.failed')],
  ] as const) {
    it(`explains ${reason} with a way forward and an accessible dismissal`, () => {
      const markup = renderToStaticMarkup(<OpenRefusalDialog reason={reason} isInline onDismiss={() => {}} />);
      expect(markup).toContain(body);
      expect(markup).toContain('data-testid="project-open-dismiss"');
      const titleId = /aria-labelledby="([^"]+)"/.exec(markup)?.[1];
      const descriptionId = /aria-describedby="([^"]+)"/.exec(markup)?.[1];
      expect(titleId).toBeDefined();
      expect(descriptionId).toBeDefined();
      const heading = /<h2\b[^>]* id="([^"]+)"[^>]*>([^<]*)<\/h2>/.exec(markup);
      expect(heading?.[1]).toBe(titleId);
      expect(heading?.[2]).toBe(title);
      expect(markup).toContain(`id="${descriptionId}"`);
      expect(markup).not.toContain('undefined');
    });
  }
});
