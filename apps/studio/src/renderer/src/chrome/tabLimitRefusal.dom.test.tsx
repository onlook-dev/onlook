import '../testing/dom.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MAX_PROJECT_TABS, type ChromeExtent, type StudioChromeBridge } from '@studio/events';
import { t } from '@studio/i18n';
import { takeComplaints } from '../testing/dom.js';
import { deferred, type Deferred } from '../testing/bridge.js';
import { mountHook, type MountedHook } from '../testing/mountHook.js';
import { useTabLimitRefusal, type TabLimitRefusalControl } from './tabLimitRefusal.js';
import { TopBarView } from './TopBar.js';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  container?.remove();
  container = undefined;
  expect(takeComplaints()).toEqual([]);
});

interface Band {
  hook: MountedHook<undefined, TabLimitRefusalControl>;
  /** Every extent the band asked main for, in order. */
  extents: readonly ChromeExtent[];
}

async function refusal(answer?: Deferred<{ height: number }>, refuses = false): Promise<Band> {
  const extents: ChromeExtent[] = [];
  window.studioChrome = {
    expandChrome: (extent: ChromeExtent) => {
      extents.push(extent);
      if (refuses) return Promise.reject(new Error('the band could not grow'));
      return answer?.promise ?? Promise.resolve({ height: window.innerHeight });
    },
  } as unknown as StudioChromeBridge;
  const hook = await mountHook(() => useTabLimitRefusal(), undefined);
  return { hook, extents };
}

describe('the band\'s answer to a + the tab limit refuses (ONL-3724)', () => {
  it('grows the view for the refusal and gives the height back on dismissal', async () => {
    const { hook, extents } = await refusal();
    await hook.settle(() => hook.current.refuse());
    expect(hook.current.isShown).toBe(true);
    expect(hook.current.isOpen).toBe(true);
    expect(extents).toEqual([{ kind: 'full' }]);
    await hook.settle(() => hook.current.dismiss());
    expect(hook.current.isShown).toBe(false);
    expect(hook.current.isOpen).toBe(false);
    expect(extents).toEqual([{ kind: 'full' }, { kind: 'band' }]);
    await hook.unmount();
  });

  it('leaves nothing grown when the refusal is dismissed before the view answers', async () => {
    const answer = deferred<{ height: number }>();
    const { hook, extents } = await refusal(answer);
    await hook.settle(() => hook.current.refuse());
    expect(hook.current.isOpen).toBe(true);
    expect(hook.current.isShown).toBe(false);
    await hook.settle(() => hook.current.dismiss());
    expect(hook.current.isOpen).toBe(false);
    await hook.settle(async () => {
      answer.settle({ height: window.innerHeight });
      await answer.promise;
    });
    expect(hook.current.isShown).toBe(false);
    expect(extents).toEqual([{ kind: 'full' }, { kind: 'band' }]);
    await hook.unmount();
  });

  it('still shows a refusal the view refused to grow for, and still closes it', async () => {
    const { hook } = await refusal(undefined, true);
    await hook.settle(() => hook.current.refuse());
    expect(hook.current.isShown).toBe(true);
    await hook.settle(() => hook.current.dismiss());
    expect(hook.current.isShown).toBe(false);
    await hook.unmount();
  });
});

async function band(count: number): Promise<HTMLDivElement> {
  window.studioChrome = {
    expandChrome: () => Promise.resolve({ height: window.innerHeight }),
  } as unknown as StudioChromeBridge;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <TopBarView
        update={null}
        tabs={Array.from({ length: count }, (_unused, index) => ({ id: `project-${String(index)}`, name: 'Project' }))}
        activeTabId="project-0"
        canCreate={count < MAX_PROJECT_TABS}
        isHome={false}
        slots={{}}
        onSelectTab={() => {}}
        onCloseTab={() => {}}
        onNewTab={() => {}}
        onRenameTab={() => {}}
        onReloadTab={() => {}}
        onFolder={() => {}}
        onToggleRail={() => {}}
        onGitAction={() => {}}
        onGitPick={() => {}}
      />,
    );
  });
  return container;
}

function press(host: HTMLElement, testId: string): void {
  const control = host.querySelector(`[data-testid="${testId}"]`);
  if (!(control instanceof HTMLElement)) throw new Error(`the band drew no ${testId}`);
  control.click();
}

describe('the band at the tab limit (ONL-3724)', () => {
  it('answers the + with the refusal, and takes it back on dismissal', async () => {
    const host = await band(MAX_PROJECT_TABS);
    expect(host.textContent).not.toContain(t('tabs.newAtLimitTitle'));
    await act(async () => { press(host, 'tab-strip-new'); });
    expect(host.textContent).toContain(t('tabs.newAtLimitTitle'));
    // Read off the dialog itself: the +'s own tooltip layer carries the same sentence.
    const body = host.querySelector('[data-testid="tab-limit-refused"]');
    expect(body?.textContent).toContain(t('tabs.newAtLimit', { max: MAX_PROJECT_TABS }));
    // The band itself is still the band: the refusal is drawn over the app, not inside the row.
    expect(host.querySelector('[data-testid="tab-strip-new"]')).not.toBeNull();
    await act(async () => { press(host, 'tab-limit-dismiss'); });
    expect(host.textContent).not.toContain(t('tabs.newAtLimitTitle'));
  });

  it('draws no refusal below the limit, where the + opens a tab', async () => {
    const host = await band(MAX_PROJECT_TABS - 1);
    await act(async () => { press(host, 'tab-strip-new'); });
    expect(host.textContent).not.toContain(t('tabs.newAtLimitTitle'));
  });
});
