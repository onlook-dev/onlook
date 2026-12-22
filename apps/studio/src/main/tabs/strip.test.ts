import { describe, expect, it, spyOn } from 'bun:test';
import type { WebContents } from 'electron';
import { IPC_EMIT, MAX_PROJECT_TABS, type ChromeSlotsPush, type TabsState } from '@studio/events';
import * as thumbnails from '../canvas/thumbnail/index.js';
import * as access from '../cloud/access.js';
import * as gitStatus from '../git-status/store.js';
import * as shots from '../images/page-shot.js';
import { TabBook } from './book.js';
import type { PreviewSurface } from './preview-state.js';
import { testSelection } from './selection.test-support.js';
import { SlotBook } from './slot-book.js';
import { TabStrip, type TabStripFacts } from './strip.js';
import type { Tab } from './tab.js';
import { seatedTabs } from './test-support.js';
import type { TabViewPool } from './view-pool.js';

function rig(facts: Partial<TabStripFacts> = {}) {
  const log: string[] = [];
  const sent: [number, string, TabsState][] = [];
  const book = new TabBook(undefined, testSelection());
  book.finishBoot();
  Object.assign(book, { persist: () => { log.push('persist'); }, sourceForActive: () => '/src', hasReachedProduct: () => true });
  const renderer = (id: number) => ({ id, isDestroyed: () => false, send: (channel: string, state: TabsState) => { sent.push([id, channel, state]); } }) as unknown as WebContents;
  const views = {
    everyRenderer: () => [renderer(1), renderer(2)],
    noteActivity: (id: string) => { log.push(`activity:${id}`); },
    resume: async (tab: Tab) => { log.push(`resume:${tab.id}`); },
  } as unknown as TabViewPool;
  const strip = new TabStrip(book, views, { chrome: () => undefined, isCreatingDraft: () => false, reservedOpenCount: () => 0, canReopen: () => false, canGoBack: () => false, canGoForward: () => false, ...facts });
  const enter = (tab: Tab): Tab => { book.enter(tab); return tab; };
  return { book, strip, log, sent, enter };
}

describe('the strip\'s state', () => {
  it('has one chip per Tab in order, each with what its record says', () => {
    const { book, strip, enter } = rig();
    enter({ id: 'home', isWorking: false });
    enter({ id: 'a', workspacePath: '/p/a', isWorking: true, status: 'waiting', health: 'failed' });
    book.select('a');
    const state = strip.state();
    expect(state.tabs.map((tab) => [tab.id, tab.purpose])).toEqual([['home', 'projects'], ['a', 'project']]);
    expect(state.tabs[1]).toMatchObject({ isWorking: true, status: 'waiting', health: 'failed', workspacePath: '/p/a' });
    expect(state.tabs[0]).not.toHaveProperty('isWorking');
    expect(state.activeId).toBe('a');
    expect(state.isHome).toBe(false);
  });

  it('is home with no selection or with the Projects Screen selected', () => {
    const { book, strip, enter } = rig();
    enter({ id: 'home', isWorking: false });
    expect(strip.state().isHome).toBe(true);
    expect(strip.state()).not.toHaveProperty('activeId');
    book.select('home');
    expect(strip.state().isHome).toBe(true);
  });

  it('offers a new Tab until Project Tabs and reserved opens fill the limit, and never while a draft is being created', () => {
    const full = rig({ reservedOpenCount: () => 1 });
    for (let index = 0; index < MAX_PROJECT_TABS - 1; index += 1) full.enter({ id: `p${String(index)}`, workspacePath: `/p/${String(index)}`, isWorking: false });
    expect(full.strip.state().canCreate).toBe(false);
    const room = rig();
    room.enter({ id: 'a', workspacePath: '/p/a', isWorking: false });
    expect(room.strip.state().canCreate).toBe(true);
    const drafting = rig({ isCreatingDraft: () => true });
    drafting.enter({ id: 'a', workspacePath: '/p/a', isWorking: false });
    expect(drafting.strip.state()).toMatchObject({ canCreate: false, isCreatingDraft: true });
  });

  it('says Back and Forward are possible only when the history says so', () => {
    const state = rig().strip.state();
    expect(state).not.toHaveProperty('canGoBack');
    expect(state).not.toHaveProperty('canGoForward');
    expect(rig({ canGoBack: () => true }).strip.state().canGoBack).toBe(true);
    expect(rig({ canGoForward: () => true }).strip.state().canGoForward).toBe(true);
  });

  it('says a closed Tab can be reopened only when the closer says so', () => {
    expect(rig().strip.state()).not.toHaveProperty('canReopen');
    expect(rig({ canReopen: () => true }).strip.state().canReopen).toBe(true);
  });

  it('offers New Blank Draft on Projects without a source workspace after reaching the product', () => {
    const { book, strip, enter } = rig();
    Object.assign(book, { sourceForActive: () => undefined });
    enter({ id: 'home', isWorking: false });
    book.select('home');
    expect(strip.state()).toMatchObject({ isHome: true, canCreate: true });
  });

  it('withholds New Blank Draft during pending setup or signout even with a source workspace', () => {
    const { book, strip, enter } = rig();
    Object.assign(book, { hasReachedProduct: () => false });
    enter({ id: 'home', isWorking: false });
    book.select('home');
    expect(strip.state().canCreate).toBe(false);
    enter({ id: 'a', workspacePath: '/p/a', isWorking: false });
    book.select('a');
    expect(strip.state().canCreate).toBe(false);
  });

  it('includes only the selected Tab’s chrome in the same state snapshot', () => {
    let chrome: ChromeSlotsPush | undefined = { tabId: 'a', slots: { rails: { left: true, right: true } } };
    const { book, strip, enter } = rig({ chrome: () => chrome });
    enter({ id: 'home', isWorking: false });
    enter({ id: 'a', workspacePath: '/p/a', isWorking: false });
    expect(strip.state()).not.toHaveProperty('chrome');
    book.select('a');
    expect(strip.state()).toMatchObject({ activeId: 'a', isHome: false, chrome });
    book.select('home');
    expect(strip.state()).not.toHaveProperty('chrome');
    chrome = { tabId: 'home', slots: { showFolder: true } };
    expect(strip.state()).toMatchObject({ activeId: 'home', isHome: true, chrome });
    chrome = undefined;
    expect(strip.state()).not.toHaveProperty('chrome');
  });
});

describe('telling the renderers', () => {
  it('sends one state to every renderer the pool lists', () => {
    const { strip, sent, enter } = rig();
    enter({ id: 'home', isWorking: false });
    strip.broadcast();
    expect(sent.map(([id, channel]) => [id, channel])).toEqual([[1, IPC_EMIT.tabsChanged], [2, IPC_EMIT.tabsChanged]]);
    expect(sent[0]![2]).toBe(sent[1]![2]);
  });

  it('an agent reaching a Project is activity and wakes a sleeping Tab, and only a changed flag is broadcast', () => {
    const { strip, log, sent, enter } = rig();
    const idle = { wake: async () => undefined, sleep: async () => undefined, isFrozen: () => false };
    const tab = enter({ id: 'a', workspacePath: '/p/a', isWorking: false, idle });
    enter({ id: 'b', workspacePath: '/p/b', isWorking: false });
    strip.noteWorking('/p/a', true);
    expect(tab.isWorking).toBe(true);
    expect(log).toEqual(['activity:a', 'resume:a']);
    expect(sent).toHaveLength(2);
    strip.noteWorking('/p/a', true);
    expect(log).toEqual(['activity:a', 'resume:a', 'activity:a', 'resume:a']);
    expect(sent).toHaveLength(2);
  });

  it("an outside agent's work spins its Project's Tab, and neither agent finishing stills the other's", () => {
    const { strip, enter } = rig();
    enter({ id: 'a', workspacePath: '/p/a', isWorking: false });
    const working = () => strip.state().tabs[0]?.isWorking === true;
    strip.noteOutsideWorking('/p/a', true);
    expect(working()).toBe(true);
    strip.noteWorking('/p/a', true);
    strip.noteWorking('/p/a', false);
    expect(working()).toBe(true);
    strip.noteWorking('/p/a', true);
    strip.noteOutsideWorking('/p/a', false);
    expect(working()).toBe(true);
    strip.noteWorking('/p/a', false);
    expect(working()).toBe(false);
  });

  it('a `done` on the selected Tab is already seen, so it never lands in the record (ONL-2364)', () => {
    const { book, strip, enter } = rig();
    const selected = enter({ id: 'a', workspacePath: '/p/a', isWorking: false });
    const background = enter({ id: 'b', workspacePath: '/p/b', isWorking: false });
    book.select('a');
    strip.noteStatus('/p/a', 'done');
    strip.noteStatus('/p/b', 'done');
    expect(selected.status).toBeUndefined();
    expect(background.status).toBe('done');
  });

  it('a drag reorders Project chips, broadcasts and persists; a drop in place does neither (ONL-2324)', () => {
    const { book, strip, log, sent, enter } = rig();
    enter({ id: 'home', isWorking: false });
    enter({ id: 'a', workspacePath: '/p/a', isWorking: false });
    enter({ id: 'b', workspacePath: '/p/b', isWorking: false });
    strip.reorder('b', 0);
    expect(book.tabIds).toEqual(['home', 'b', 'a']);
    expect(log).toEqual(['persist']);
    expect(sent).toHaveLength(2);
    strip.reorder('b', 0);
    expect(log).toEqual(['persist']);
    expect(sent).toHaveLength(2);
  });
});

const RECORDED = { showFolder: true, rails: { left: true, right: false } };

function previewSurface(id: string): PreviewSurface {
  let placement: PreviewSurface['placement'] = 'attached';
  return {
    senderId: 10,
    pageId: 20,
    get placement() { return placement; },
    state: () => ({ id, revision: 0, name: 'Home', url: 'http://localhost:3000/', phase: 'ready', placement, canGoBack: false, canGoForward: false }),
    show: () => undefined,
    hide: () => undefined,
    detach: () => { placement = 'detached'; },
    attach: () => { placement = 'attached'; },
    focus: () => undefined,
    layout: () => undefined,
    refreshRecovery: () => undefined,
    act: () => undefined,
    dispose: () => undefined,
  };
}

/** The source Tab with its band settled, and the Preview it opened in front. */
function previewing(seats: Record<string, unknown> = {}) {
  const source = { id: 'source', workspacePath: '/p/source', isWorking: false };
  const slots = new SlotBook();
  slots.adopt(source.id, 7);
  slots.record(source.id, 7, RECORDED);
  const host = seatedTabs({
    tabs: new Map([[source.id, source]]),
    order: [source.id],
    hasReachedProduct: () => true,
    slots,
    persistWindows: () => undefined,
    expand: () => ({ height: 0 }),
    pushOnScreen: () => undefined,
    broadcastTabs: () => undefined,
    ...seats,
  });
  host.activeId = source.id;
  host.pieces.book.previews.set('preview', { id: 'preview', sourceId: source.id, key: 20, surface: previewSurface('preview') });
  host.activate('preview');
  return host;
}

describe('the band while a Preview is in front (ONL-3777)', () => {
  it('publishes a band of its own, keyed to the Preview, carrying the folder control alone', () => {
    const state: TabsState = previewing().state();
    expect(state.activeId).toBe('preview');
    expect(state.chrome).toEqual({ tabId: 'preview', slots: { showFolder: true } });
    expect(state.chrome?.slots).not.toHaveProperty('rails');
    expect(state.chrome?.slots).not.toHaveProperty('git');
  });

  it('collapses that band for a signed-out session, as it does a Tab’s', () => {
    const signedOut = spyOn(access, 'hasOnlookSession').mockReturnValue(false);
    try {
      expect(previewing().state().chrome).toEqual({ tabId: 'preview', slots: { blendsIntoScreen: true, tabsHidden: true } });
    } finally {
      signedOut.mockRestore();
    }
  });

  it('gives the source Tab its own settled controls back when the selection returns to it', () => {
    const host = previewing();
    host.activeId = 'source';
    expect(host.state().chrome).toEqual({ tabId: 'source', slots: RECORDED });
  });

  it('leaves the Preview for the Projects Screen when Projects is pressed', () => {
    let homeVisits = 0;
    const host = previewing({ goHome: () => { homeVisits += 1; } });
    host.handleAction({ tabId: 'preview', slot: 'folder' });
    expect(homeVisits).toBe(1);
  });
});

const PAGE_SHOT = { url: 'http://localhost:3000/', picture: 'data:image/png;base64,page' };

function holdingPreview(surface: PreviewSurface = previewSurface('preview')) {
  const rigged = rig();
  rigged.enter({ id: 'a', workspacePath: '/p/a', isWorking: false });
  rigged.book.previews.set('preview', { id: 'preview', sourceId: 'a', key: 20, surface });
  return rigged;
}

describe('the card a hovered chip opens (ONL-3777)', () => {
  it('carries the picture stored for that Preview, with no edited time and no git facts', () => {
    const { strip } = holdingPreview();
    const stored = spyOn(shots, 'pageShot').mockImplementation((id: string) => (id === 'preview' ? PAGE_SHOT : undefined));
    try {
      const card = strip.previewOf('preview');
      expect(card).toEqual({ previewUrl: PAGE_SHOT.picture });
      expect(card).not.toHaveProperty('editedAt');
      expect(card).not.toHaveProperty('git');
    } finally {
      stored.mockRestore();
    }
  });

  it('is empty for a Preview that stored no picture', () => {
    expect(holdingPreview().strip.previewOf('preview')).toEqual({});
  });

  it('is empty for a Preview whose navigation closed, without reaching its surface', () => {
    const closed: PreviewSurface = { ...previewSurface('preview'), state: () => { throw new Error('Preview is closed'); } };
    expect(holdingPreview(closed).strip.previewOf('preview')).toEqual({});
  });

  it('still carries a Project Tab’s thumbnail and when it was edited', () => {
    const { strip } = holdingPreview();
    const thumb = spyOn(thumbnails, 'projectThumbnail').mockReturnValue({ url: 'studio-thumb://doc/1', mtimeMs: Date.UTC(2026, 0, 2, 3, 4, 5) });
    const row = spyOn(gitStatus, 'gitStatusRowFor').mockReturnValue(undefined);
    try {
      expect(strip.previewOf('a')).toEqual({ previewUrl: 'studio-thumb://doc/1', editedAt: '2026-01-02T03:04:05.000Z' });
    } finally {
      thumb.mockRestore();
      row.mockRestore();
    }
  });
});
