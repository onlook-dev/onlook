import { expect, test } from 'bun:test';
import type { Tab } from './tab.js';
import { seatedTabs } from './test-support.js';

const WINDOW_ID = 7;

function rig(tab: Tab, seats: Record<string, unknown> = {}): { host: ReturnType<typeof seatedTabs>; opened: (string | undefined)[]; focused: string[] } {
  const opened: (string | undefined)[] = [];
  const focused: string[] = [];
  const host = seatedTabs({
    window: { isFocused: () => true, id: WINDOW_ID },
    hasReachedProduct: () => true,
    tabs: new Map([[tab.id, tab]]),
    order: [tab.id],
    activeId: tab.id,
    contentsFor: (id: string) => ({ id, focus: () => { focused.push(id); } }),
    open: (createFrom?: string) => {
      opened.push(createFrom);
      return 'tab-opened';
    },
    ...seats,
  });
  return { host, opened, focused };
}

test('⌘T on Projects opens no Tab and moves no focus, and the + there still offers New Blank Draft', () => {
  const { host, opened, focused } = rig({ id: 'home', isWorking: false });

  expect(host.state()).toMatchObject({ isHome: true, canCreate: true });
  expect(host.handleCommand({ kind: 'new' }, { windowId: WINDOW_ID })).toBe(true);
  expect(host.openFromActive()).toBeUndefined();
  expect(opened).toEqual([]);
  expect(focused).toEqual([]);
});

test('a Project the registry no longer records offers no new Tab at all', () => {
  const { host, opened, focused } = rig(
    { id: 'project', workspacePath: '/fixture/project', isWorking: false },
    { sourceForActive: () => undefined },
  );

  expect(host.state()).toMatchObject({ isHome: false, canCreate: false });
  expect(host.handleCommand({ kind: 'new' }, { windowId: WINDOW_ID })).toBe(true);
  expect(host.openFromActive()).toBeUndefined();
  expect(opened).toEqual([]);
  expect(focused).toEqual([]);
});

test('⌘T on a Project opens a Tab cut from that Project’s own source', () => {
  const { host, opened, focused } = rig(
    { id: 'project', workspacePath: '/fixture/project', isWorking: false },
    { sourceForActive: () => '/fixture/source' },
  );

  expect(host.state()).toMatchObject({ isHome: false, canCreate: true });
  expect(host.handleCommand({ kind: 'new' }, { windowId: WINDOW_ID })).toBe(true);
  expect(opened).toEqual(['/fixture/source']);
  expect(focused).toEqual(['project']);
});
