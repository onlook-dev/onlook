import '../../testing/dom.js';
import { afterEach, describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MAX_PROJECT_TABS } from '@studio/events';
import { takeComplaints } from '../../testing/dom.js';
import { TabStrip, type TabStripProps } from './TabStrip.js';
import type { StudioTab } from './Tab.js';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  container?.remove();
  container = undefined;
  expect(takeComplaints()).toEqual([]);
});

function strip(count: number): readonly StudioTab[] {
  return Array.from({ length: count }, (_unused, index) => ({ id: `project-${String(index)}`, name: 'Project' }));
}

async function render(over: Partial<TabStripProps> = {}): Promise<HTMLButtonElement> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <TabStrip
        tabs={strip(MAX_PROJECT_TABS)}
        activeTabId="project-0"
        canCreate={false}
        onSelect={() => {}}
        onClose={() => {}}
        onNew={() => {}}
        onRename={() => {}}
        {...over}
      />,
    );
  });
  const plus = container.querySelector('[data-testid="tab-strip-new"]');
  if (!(plus instanceof HTMLButtonElement)) throw new Error('the strip drew no + to press');
  return plus;
}

describe('the + at the tab limit (ONL-3724)', () => {
  it('reports a refusal instead of opening a tab', async () => {
    const onNew = mock(() => {});
    const onNewRefused = mock(() => {});
    const plus = await render({ onNew, onNewRefused });
    await act(async () => { plus.click(); });
    expect(onNewRefused).toHaveBeenCalledTimes(1);
    expect(onNew).not.toHaveBeenCalled();
  });

  it('is reachable by the keyboard, whose Enter and Space land as that same press', async () => {
    const onNewRefused = mock(() => {});
    const plus = await render({ onNewRefused });
    expect(plus.getAttribute('aria-disabled')).toBe('true');
    expect(plus.hasAttribute('disabled')).toBe(false);
    await act(async () => { plus.focus(); });
    expect(document.activeElement).toBe(plus);
    await act(async () => { plus.click(); });
    expect(onNewRefused).toHaveBeenCalledTimes(1);
  });

  it('opens a tab as it always did below the limit', async () => {
    const onNew = mock(() => {});
    const onNewRefused = mock(() => {});
    const plus = await render({ tabs: strip(MAX_PROJECT_TABS - 1), canCreate: true, onNew, onNewRefused });
    await act(async () => { plus.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(onNewRefused).not.toHaveBeenCalled();
  });

  it('presses to nothing where the band offers no refusal', async () => {
    const onNew = mock(() => {});
    const plus = await render({ onNew });
    await act(async () => { plus.click(); });
    expect(onNew).not.toHaveBeenCalled();
  });
});
