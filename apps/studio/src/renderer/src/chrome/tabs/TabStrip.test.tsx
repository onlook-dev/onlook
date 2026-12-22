// Markup only: Bun has no DOM, so a hover layer is read from the tree the strip renders, never opened.

import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TabPreview } from '@studio/events';

import { forgetClosedCards, previewTab, TabStrip, type TabStripProps } from './TabStrip.js';

const noop = (): void => {};

const LONG = 'A project with a very long name indeed that cannot fit';

const STRIP = new Map([
  ['active', { id: 'active', name: 'Untitled project' }],
  ['other', { id: 'other', name: 'Project' }],
]);

function admitted(hoveredId: string | undefined, over: Partial<Parameters<typeof previewTab>[0]> = {}): string | undefined {
  return previewTab({ hoveredId, tabs: STRIP, isBlocked: false, ...over });
}

describe('which hovered tab opens a preview', () => {
  it('opens one for the active tab', () => {
    expect(admitted('active')).toBe('active');
  });

  it('opens one for a tab that is not active', () => {
    expect(admitted('other')).toBe('other');
  });

  it('rejects a removed hovered id while another tab remains', () => {
    expect(admitted('closed')).toBeUndefined();
  });

  it('rejects the last closed tab and absent hover', () => {
    expect(admitted('closed', { tabs: new Map() })).toBeUndefined();
    expect(admitted(undefined)).toBeUndefined();
  });

  it('opens none for a tab being renamed or just pressed, or while a drag or the new-tab menu holds the strip', () => {
    expect(admitted('other', { editingId: 'other' })).toBeUndefined();
    expect(admitted('other', { pressedId: 'other' })).toBeUndefined();
    expect(admitted('other', { isBlocked: true })).toBeUndefined();
  });
});

describe('the cards the strip keeps warm (ONL-3777)', () => {
  it('forgets a closed Preview’s card and keeps every chip that is still there', () => {
    const cache = new Map<string, TabPreview>([
      ['project', { previewUrl: 'studio-thumb://doc/1' }],
      ['preview', { previewUrl: 'data:image/png;base64,page' }],
    ]);
    forgetClosedCards(cache, ['project']);
    expect([...cache]).toEqual([['project', { previewUrl: 'studio-thumb://doc/1' }]]);
  });
});

function render(over: Partial<TabStripProps> = {}): string {
  return renderToStaticMarkup(
    <TabStrip
      canCreate
      tabs={[{ id: 't1', name: LONG }]}
      activeTabId="t1"
      onSelect={noop}
      onClose={noop}
      onNew={noop}
      onRename={noop}
      onReload={noop}
      {...over}
    />,
  );
}

it('replaces the new-tab menu with a noninteractive loading indicator while a Blank Draft is being created', () => {
  const markup = render({ onNewDraft: noop, isCreatingDraft: true });
  expect(markup).toContain('data-testid="tab-strip-new-loading"');
  expect(markup).not.toContain('data-testid="tab-strip-new"');
});

describe('a too-long tab name', () => {
  it('is written once, with no copy waiting in a tooltip', () => {
    expect(render().replace(/ aria-label="[^"]*"/gu, '').split(LONG)).toHaveLength(2);
  });

  it('still clips a too-long name in place on the tab', () => {
    const markup = render();
    expect(markup).toContain('data-testid="tab-label-t1"');
    expect(markup).toContain('overflow:hidden;white-space:nowrap');
    expect(markup).toContain(LONG);
  });
});
