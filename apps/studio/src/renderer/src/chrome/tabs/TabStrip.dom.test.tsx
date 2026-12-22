import { afterEach, expect, test } from 'bun:test';
import { takeComplaints } from '../../testing/dom.js';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MAX_PROJECT_TABS } from '@studio/events';
import { t } from '@studio/i18n';
import { TabStrip, type TabStripProps } from './TabStrip.js';

let root: Root;
let container: HTMLElement;

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  expect(takeComplaints()).toEqual([]);
});

const noop = (): void => {};

const FULL = Array.from({ length: MAX_PROJECT_TABS }, (_unused, index) => ({ id: `t${String(index)}`, name: 'Project' }));
const CASES: readonly [string, Partial<TabStripProps>, string][] = [
  ['alone', {}, t('tabs.new')],
  ['with the draft menu', { onNewDraft: noop }, t('tabs.new')],
  ['on a full strip', { tabs: FULL, activeTabId: 't0' }, t('tabs.newAtLimit', { max: MAX_PROJECT_TABS })],
];

for (const [name, over, words] of CASES) {
  test(`the new-tab control opens one hint below its trailing edge, and it says why it cannot act: ${name} (ONL-2485)`, async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<TabStrip canCreate tabs={[{ id: 't1', name: 'Project' }]} activeTabId="t1" onSelect={noop} onClose={noop} onNew={noop} onRename={noop} onReload={noop} {...over} />);
    });
    await act(async () => { container.querySelector<HTMLElement>('[data-testid="tab-strip-new"]')!.focus(); });
    await act(async () => { await Bun.sleep(400); });
    const hints = [...document.querySelectorAll<HTMLElement>('[role="tooltip"]')];
    expect(hints.map((hint) => hint.textContent)).toEqual([words]);
    /* Read as written: happy-dom drops the anchor properties, and a centred or start-aligned hint would slide past the window's edge. */
    const placed = hints[0]!.getAttribute('style') ?? '';
    expect(placed).toContain('justify-self: self-end');
    expect(placed).toContain('align-self: unsafe self-start');
  });
}
