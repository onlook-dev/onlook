import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ShareSnapshot } from '@studio/events';
import { SharePanelSurface } from './SharePanel.js';

function render(snapshot: ShareSnapshot, outOfDate = false) {
  return renderToStaticMarkup(<SharePanelSurface snapshot={snapshot} outOfDate={outOfDate} pending={false} copied={false} command={() => {}} fix={() => {}} />);
}

it('shows link controls and freshness only for a shared item', () => {
  const url = 'https://example.test/s/sample';
  const shared = render({ phase: 'shared', url, publishedRevision: 'old' }, true);
  for (const text of ['example.test/s/sample', 'Copy link', 'Update', 'Page changed', 'Anyone with the link can view']) expect(shared).toContain(text);
  expect(render({ phase: 'shared', url, publishedRevision: 'current' })).not.toContain('Update');
  for (const phase of ['not-shared', 'signing-in', 'checking', 'publishing', 'taking-down', 'taken-down'] as const) {
    const closed = render({ phase }, true);
    expect(closed).not.toContain('Stop sharing');
    expect(closed).not.toContain('Page changed');
    expect(closed).not.toContain('data-testid="canvas-share-url"');
  }
});

it('keeps the live URL available through blocked and failed updates', () => {
  const link = { url: 'https://example.test/s/sample', publishedRevision: '1' };
  const updating = render({ phase: 'updating', live: link });
  expect(updating).toContain('Copy link');
  expect(updating).toContain('Updating');
  const blocked = render({ phase: 'needs-review', live: link, findings: ['credential-like'] });
  expect(blocked).toContain('Copy link');
  expect(blocked).toContain('Fix in Chat');
  const failed = render({ ...link, phase: 'shared', issue: 'update' });
  expect(failed).toContain('Copy link');
  expect(failed).toContain('Try again');
  expect(failed).toContain('Upload failed');
});

it('distinguishes review, failure, retirement and a disabled link', () => {
  const review = render({ phase: 'needs-review', findings: ['visible-frame-data', 'credential-like'] });
  for (const text of ['2 issues to fix', 'Anyone with the link', 'Details', 'Fix in Chat']) expect(review).toContain(text);
  expect(review).not.toContain('Continue');
  expect(render({ phase: 'failed', issue: 'publish' })).toContain('Try again');
  expect(render({ phase: 'taken-down' })).toContain('Share link');
  const disabled = render({ phase: 'disabled', reason: 'disabled-by-onlook' });
  expect(disabled).toContain('Sharing is off for this workspace');
  expect(disabled).not.toContain('Copy link');
});

it('announces the phase once and keeps the waiting bar decorative', () => {
  const checking = render({ phase: 'checking' });
  expect(checking).toContain('role="status" class="canvas-share-announcement">Checking</span>');
  expect(checking).toContain('aria-hidden="true" data-testid="canvas-share-phase"');
  expect(checking).toContain('aria-hidden="true" class="canvas-share-progress"');
  expect(render({ phase: 'needs-review', findings: ['local-address'] })).not.toContain('canvas-share-progress');
});
