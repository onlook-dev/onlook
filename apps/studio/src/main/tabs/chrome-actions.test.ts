import { expect, test } from 'bun:test';
import { IPC_EMIT, type ChromeSlotAction, type ChromeSlotsPush } from '@studio/events';
import { SlotBook } from './slot-book.js';
import { seatedTabs } from './test-support.js';

const SETTLED = { showFolder: true, rails: { left: true, right: true } };

/** The Tab's band as its own renderer last settled it, which is what a kept control shows. */
function settledSlots(tabId: string, owner: number): SlotBook {
  const slots = new SlotBook();
  slots.adopt(tabId, owner);
  slots.record(tabId, owner, SETTLED);
  return slots;
}

test('discarding a background renderer retains its last top-bar snapshot for thaw', () => {
  const slots = new SlotBook();
  const snapshot = { showFolder: true, rails: { left: true, right: false } };
  slots.adopt('project', 1);
  slots.record('project', 1, snapshot);
  const host = seatedTabs({ slots, endWatch: () => {}, forgetWarm: () => {} });
  host.slotsPhase({ id: 'project' }, 1, 'frozen');
  host.viewDiscarded({ id: 'project' });
  expect(slots.forTab('project', 'project', true)).toEqual(snapshot);
});

test('promoting a spare carries the logical tab snapshot to its new renderer identity', () => {
  const slots = new SlotBook();
  const snapshot = { showFolder: true, rails: { left: true, right: true } };
  slots.adopt('project', 1);
  slots.record('project', 1, snapshot);
  const tab = { id: 'project', workspacePath: '/fixture/project', isWorking: false };
  const host = seatedTabs({ slots, tabs: new Map([[tab.id, tab]]), order: [tab.id], cooling: { forget: () => {} } });
  host.rekey(tab, 'replacement');
  expect(slots.forTab('replacement', 'project', true)).toEqual(snapshot);
});

test('incoming chrome is recorded but cannot replace the outgoing band before the tab is revealed', () => {
  const pushes: ChromeSlotsPush[] = [];
  const tab = { id: 'incoming' };
  const sender = { id: 90 };
  const slots = new SlotBook();
  slots.adopt(tab.id, sender.id);
  const host = seatedTabs({
    activeId: tab.id,
    visibleId: 'outgoing',
    tabFor: () => tab,
    slots,
    cooling: { touch: () => {} },
    purposeOf: () => 'projects',
    hasReachedProduct: () => true,
    pushSlots: (push: ChromeSlotsPush) => { pushes.push(push); },
  });
  host.handleSlots(sender, { tabId: tab.id, slots: { blendsIntoScreen: true } });
  host.handleSlots(sender, { tabId: tab.id, slots: {} });
  host.handleSlots(sender, { tabId: tab.id, slots: { showFolder: true } });
  expect(pushes).toEqual([]);
  host.visibleId = tab.id;
  host.publishVisibleSlots(tab);
  expect(pushes).toEqual([{ tabId: tab.id, slots: { showFolder: true } }]);
});

test('New Blank Draft stays in the active project while its request is delivered', () => {
  let homeVisits = 0;
  const forwarded: unknown[][] = [];
  const contents = { id: 12, isDestroyed: () => false, send: (...args: unknown[]) => { forwarded.push(args); } };
  const host = seatedTabs({
    activeId: 'project',
    hasReachedProduct: () => true,
    isAtProjectLimit: () => false,
    goHome: () => { homeVisits += 1; },
    contentsFor: () => contents,
  });
  host.newDraft();
  expect(homeVisits).toBe(0);
  expect(forwarded).toEqual([[IPC_EMIT.tabsDraftRequested, undefined]]);
  expect(host.takeDraftRequest(contents.id)).toBe(true);
  expect(host.takeDraftRequest(contents.id)).toBe(false);
});

test('New Blank Draft ignores requests while busy, at the tab limit, or behind the account gate', () => {
  for (const blockedBy of ['busy', 'limit', 'gate']) {
    const forwarded: unknown[] = [];
    const host = seatedTabs({
      activeId: 'project',
      isCreatingDraft: blockedBy === 'busy',
      hasReachedProduct: () => blockedBy !== 'gate',
      isAtProjectLimit: () => blockedBy === 'limit',
      contentsFor: () => ({ isDestroyed: () => false, send: () => { forwarded.push(true); } }),
    });
    host.newDraft();
    expect(forwarded).toEqual([]);
  }
});

test('Blank Draft creation reserves the final project slot and releases it on failure', () => {
  const broadcasts: boolean[] = [];
  const host = seatedTabs({
    isCreatingDraft: false,
    hasReachedProduct: () => true,
    projectTabCount: () => 8,
    broadcastTabs: () => { broadcasts.push(true); },
  });
  expect(host.beginDraftCreation()).toBe(true);
  expect(host.beginDraftCreation()).toBe(false);
  host.setDraftCreating(false);
  host.setDraftCreating(false);
  expect(broadcasts).toEqual([true, true]);
  expect(host.beginDraftCreation()).toBe(true);
});

test('a saved project cannot consume a Blank Draft reservation from the Projects tab', () => {
  const host = seatedTabs({
    isCreatingDraft: true,
    isAtProjectLimit: () => true,
    tabForViewId: (viewId: number) => viewId === 1 ? { id: 'projects' } : { id: 'editor', workspacePath: '/current' },
    tabForWorkspace: (workspacePath: string) => workspacePath === '/current' ? 'editor' : undefined,
  });
  expect(host.reserveProjectOpen(1, '/saved')).toBe(false);
  expect(host.reserveProjectOpen(1, '/current')).toBe(true);
  expect(host.reserveProjectOpen(2, '/saved')).toBe(true);
});

test('saved-project admission holds capacity through asynchronous renderer landing', () => {
  const host = seatedTabs({
    isCreatingDraft: true,
    projectTabCount: () => 7,
    tabForViewId: () => ({ id: 'projects' }),
    tabForWorkspace: () => undefined,
    hasReachedProduct: () => true,
    broadcastTabs: () => {},
  });
  expect(host.reserveProjectOpen(1, '/saved')).toBe(true);
  expect(host.reserveProjectOpen(1, '/missing')).toBe(true);
  host.releaseProjectOpen(1, '/missing');
  expect(host.reserveProjectOpen(2, '/other')).toBe(false);
  expect(host.reserveProjectOpen(1, '/saved')).toBe(true);
  host.releaseProjectOpen(1, '/saved');
  expect(host.reserveProjectOpen(2, '/other')).toBe(false);
  host.releaseProjectOpen(1, '/stale');
  expect(host.reserveProjectOpen(2, '/other')).toBe(false);
  host.releaseProjectOpen(1, '/saved');
  expect(host.reserveProjectOpen(2, '/other')).toBe(true);
});

test('queued chrome actions cannot reach the mounted editor after account access is blocked', () => {
  let ready = true;
  let homeVisits = 0;
  const forwarded: unknown[][] = [];
  const host = seatedTabs({
    activeId: 'project',
    visibleId: 'project',
    hasReachedProduct: () => ready,
    goHome: () => { homeVisits += 1; },
    slots: settledSlots('project', 44),
    contentsFor: () => ({ id: 44, isDestroyed: () => false, send: (...args: unknown[]) => { forwarded.push(args); } }),
  });
  const actions: ChromeSlotAction[] = [
    { tabId: 'project', slot: 'folder' },
    { tabId: 'project', slot: 'rail', side: 'left' },
    { tabId: 'project', slot: 'git', kind: 'action' },
  ];
  ready = false;
  for (const action of actions) host.handleAction(action);
  expect(homeVisits).toBe(0);
  expect(forwarded).toEqual([]);
  ready = true;
  for (const action of actions) host.handleAction(action);
  expect(homeVisits).toBe(1);
  expect(forwarded).toEqual(actions.slice(1).map((action) => [IPC_EMIT.chromeActionForwarded, action]));
});

test('neither stale outgoing controls nor incoming actions reach a project while its cover is visible', () => {
  const forwarded: unknown[][] = [];
  const slots = settledSlots('incoming', 55);
  slots.adopt('outgoing', 55);
  slots.record('outgoing', 55, SETTLED);
  const host = seatedTabs({
    activeId: 'incoming',
    visibleId: 'outgoing',
    hasReachedProduct: () => true,
    slots,
    contentsFor: () => ({ id: 55, isDestroyed: () => false, send: (...args: unknown[]) => { forwarded.push(args); } }),
  });
  for (const tabId of ['outgoing', 'incoming']) {
    host.handleAction({ tabId, slot: 'git', kind: 'action' });
    host.handleAction({ tabId, slot: 'rail', side: 'left' });
  }
  expect(forwarded).toEqual([]);
  host.visibleId = 'incoming';
  const action = { tabId: 'incoming', slot: 'git', kind: 'action' } as const;
  host.handleAction(action);
  expect(forwarded).toEqual([[IPC_EMIT.chromeActionForwarded, action]]);
});

test('a git action pressed anywhere in a switch waits for the renderer whose controls are shown', () => {
  const forwarded: unknown[][] = [];
  const slots = settledSlots('incoming', 1);
  const renderer = (id: number) => ({ id, isDestroyed: () => false, send: (...args: unknown[]) => { forwarded.push(args); } });
  let contents = renderer(1);
  const host = seatedTabs({
    activeId: 'incoming',
    visibleId: 'outgoing',
    hasReachedProduct: () => true,
    slots,
    contentsFor: () => contents,
  });
  const action = { tabId: 'incoming', slot: 'git', kind: 'action' } as const;

  host.handleAction(action);
  expect(forwarded).toEqual([]);

  host.visibleId = 'incoming';
  contents = renderer(2);
  slots.adopt('incoming', 2);
  expect(slots.forTab('incoming', 'project', true)).toEqual(SETTLED);
  host.handleAction(action);
  expect(forwarded).toEqual([]);

  slots.record('incoming', 2, SETTLED);
  host.handleAction(action);
  expect(forwarded).toEqual([[IPC_EMIT.chromeActionForwarded, action]]);
});

test('a Tab that thawed on its own renderer acts on the controls it kept', () => {
  const forwarded: unknown[][] = [];
  const slots = settledSlots('project', 3);
  const host = seatedTabs({
    activeId: 'project',
    visibleId: 'project',
    hasReachedProduct: () => true,
    slots,
    contentsFor: () => ({ id: 3, isDestroyed: () => false, send: (...args: unknown[]) => { forwarded.push(args); } }),
  });
  const action = { tabId: 'project', slot: 'rail', side: 'left' } as const;

  host.slotsPhase({ id: 'project' }, 3, 'frozen');
  host.handleAction(action);
  expect(forwarded).toEqual([]);

  host.slotsPhase({ id: 'project' }, 3, 'live');
  host.handleAction(action);
  expect(forwarded).toEqual([[IPC_EMIT.chromeActionForwarded, action]]);
});

test('a Tab cooled before it ever published is freed by its renderer, not by the thaw alone', () => {
  const forwarded: unknown[][] = [];
  const slots = new SlotBook();
  slots.adopt('project', 9);
  const host = seatedTabs({
    activeId: 'project',
    visibleId: 'project',
    hasReachedProduct: () => true,
    slots,
    contentsFor: () => ({ id: 9, isDestroyed: () => false, send: (...args: unknown[]) => { forwarded.push(args); } }),
  });
  const action = { tabId: 'project', slot: 'git', kind: 'action' } as const;

  host.slotsPhase({ id: 'project' }, 9, 'frozen');
  host.slotsPhase({ id: 'project' }, 9, 'live');
  host.handleAction(action);
  expect(forwarded).toEqual([]);

  host.slotsPhase({ id: 'project' }, 9, 'thawing');
  slots.record('project', 9, SETTLED);
  host.handleAction(action);
  expect(forwarded).toEqual([[IPC_EMIT.chromeActionForwarded, action]]);
});

test('Projects navigation works for either tab while active and visible tabs differ', () => {
  let homeVisits = 0;
  const host = seatedTabs({
    activeId: 'incoming', visibleId: 'outgoing',
    hasReachedProduct: () => true,
    goHome: () => { homeVisits += 1; },
  });
  for (const tabId of ['incoming', 'outgoing']) host.handleAction({ tabId, slot: 'folder' });
  expect(homeVisits).toBe(2);
});
