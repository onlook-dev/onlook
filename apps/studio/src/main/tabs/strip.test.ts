import { describe, expect, it } from 'bun:test';
import type { WebContents } from 'electron';
import { IPC_EMIT, MAX_PROJECT_TABS, type ChromeSlotsPush, type TabsState } from '@studio/events';
import { TabBook } from './book.js';
import { TabStrip, type TabStripFacts } from './strip.js';
import type { Tab } from './tab.js';
import type { TabViewPool } from './view-pool.js';

function rig(facts: Partial<TabStripFacts> = {}) {
  const log: string[] = [];
  const sent: [number, string, TabsState][] = [];
  const book = new TabBook(undefined);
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
    const idle = { wake: async () => undefined, sleep: async () => undefined };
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

  it('the band carries the outside agent until it leaves', () => {
    const { strip, sent } = rig();
    strip.noteOutsideAgent({ agent: 'codex', isWorking: true });
    expect(sent.at(-1)?.[2].outsideAgent).toEqual({ agent: 'codex', isWorking: true });
    strip.noteOutsideAgent(undefined);
    expect(sent.at(-1)?.[2]).not.toHaveProperty('outsideAgent');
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
