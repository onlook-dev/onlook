import { afterEach, describe, expect, it } from 'bun:test';
import type { WebContentsView } from 'electron';
import { TabActivation } from './activation.js';
import { TabBook } from './book.js';
import { observeProjectOpened, resetProjectOpened } from './opened.js';
import { observeAgentBringingTab, observePersonSwitchingTab } from './signals.js';
import type { TabPresence } from './presence.js';
import type { TabPresentation } from './presentation.js';
import type { Owned, Tab } from './tab.js';
import type { TabViewPool } from './view-pool.js';
import type { TabWindow } from './window.js';
import type { PreviewSurface } from './preview-state.js';
import { SettingsRequest } from './settings-request.js';

function rig() {
  const log: string[] = [];
  const requested: string[] = [];
  const surfaces: PreviewSurface[] = [];
  const activation = new TabActivation({
    get book() { return book; }, get window() { return window; }, get views() { return views; },
    get presentation() { return presentation; }, get presence() { return presence; },
    createPreview: (id, name, url) => {
      let placement: 'attached' | 'detached' = 'attached';
      const surface: PreviewSurface = {
        senderId: surfaces.length + 10, pageId: surfaces.length + 20,
        get placement() { return placement; },
        state: () => ({ id, name, url, placement, phase: 'ready', revision: 0, canGoBack: false, canGoForward: false }),
        show: () => { log.push(`show:${id}`); }, hide: () => { log.push(`hide:${id}`); },
        detach: drop => { placement = 'detached'; log.push(`detach:${id}:${drop?.at === undefined ? 'centred' : `${drop.at.x},${drop.at.y}`}`); }, attach: () => { placement = 'attached'; },
        focus: () => { log.push(`focus:${id}`); }, layout: () => undefined,
        refreshRecovery: () => undefined,
        act: action => { log.push(action.kind); }, dispose: () => { log.push(`dispose:${id}`); },
      };
      surfaces.push(surface);
      return surface;
    },
    followSettingsRequest: leavingId => { log.push(`follow-settings:${String(leavingId)}`); },
    tabsChanged: () => { log.push('tabs-changed'); },
  });
  const book = new TabBook(undefined, activation);
  book.finishBoot();
  Object.assign(book, { persist: () => { log.push('persist'); } });
  let resumed: { resolve: () => void; reject: (error: unknown) => void } | undefined;
  const views = {
    noteActivity: (id: string) => { log.push(`activity:${id}`); },
    resume: (tab: Tab) => {
      log.push(`resume:${tab.id}`);
      return new Promise<void>((resolve, reject) => {
        resumed = { resolve: () => { delete (tab as Owned<'idle'>).idle; resolve(); }, reject };
      });
    },
    teardown: (id: string) => { log.push(`teardown:${id}`); const tab = book.tabById(id); if (tab) { delete (tab as Owned<'idle'>).idle; delete (tab as Owned<'view'>).view; } },
  } as unknown as TabViewPool;
  const presentation = {
    pressed: (tab: Tab) => { log.push(`pressed:${tab.id}`); },
    present: () => { log.push(`present:selected=${String(book.selectedId)}`); },
    dropCover: () => { log.push('drop-cover'); },
    warm: (tab: Tab) => { log.push(`warm:${tab.id}`); return tab; },
    forgetWarm: (tab: Tab) => { log.push(`forget-warm:${tab.id}`); },
    assign: (tab: Tab) => { log.push(`assign:${tab.id}`); },
    promoteRestored: () => false,
    requestFirstPaint: (tab: Tab) => { requested.push(tab.id); },
  } as unknown as TabPresentation;
  const presence = {
    pushOnScreen: () => { log.push('on-screen'); },
    noteActiveProjectShown: (by: string) => { log.push(`shown:${by}`); },
  } as unknown as TabPresence;
  const window = { expand: (extent: { kind: string }) => { log.push(`expand:${extent.kind}`); return { height: 0 }; } } as unknown as TabWindow;
  const view = (id: number): WebContentsView => ({ webContents: { id, isDestroyed: () => false } }) as unknown as WebContentsView;
  const enter = (tab: Tab): Tab => { book.enter(tab); return tab; };
  return { book, activation, log, requested, enter, view, surfaces, resumed: () => resumed! };
}

describe('a press on a Tab', () => {
  it('owns one selection across previews and windows without recreating or reloading a page', () => {
    const { activation, book, enter, view, surfaces, log } = rig();
    enter({ id: 'source', workspacePath: '/project', isWorking: false, view: view(1) });
    activation.activate('source');
    activation.openPreview('source', 10, 'Home', 'https://example.com/', '/project');
    const first = activation.selection!.id;
    activation.openPreview('source', 11, 'About', 'https://example.com/about', '/project');
    const second = activation.selection!.id;
    expect(activation.selection).toEqual({ kind: 'preview', id: second });
    expect(book.selectedId).toBeUndefined(); expect(book.activeContents()).toBeUndefined(); expect(book.sourceForActive()).toBeUndefined();
    const settings = new SettingsRequest({ selectedId: () => book.selectedId, contentsFor: id => book.contentsFor(id) });
    settings.reveal(); expect(settings.take(1)).toBe(false);
    activation.openPreview('source', 10, 'Home', 'https://example.com/', '/project');
    expect(activation.selection).toEqual({ kind: 'preview', id: first });
    activation.actOnPreview(first, { kind: 'detach' });
    expect(activation.selection).toEqual({ kind: 'tab', id: 'source' });
    activation.activate(first);
    expect(activation.selection).toEqual({ kind: 'tab', id: 'source' });
    activation.actOnPreview(first, { kind: 'attach' });
    expect(activation.selection).toEqual({ kind: 'preview', id: first });
    expect(surfaces).toHaveLength(2); expect(log.filter(event => event === 'reload' || event === 'navigate')).toHaveLength(0);
    activation.closePreview(first);
    expect(activation.selection).toEqual({ kind: 'tab', id: 'source' });
    book.remove('source'); activation.reconcilePreviews();
    expect(book.previews.size).toBe(0); expect(log.filter(event => event.startsWith('dispose:'))).toHaveLength(2);
  });

  it('a preview supersedes a waking tab and closing mid-flight cannot reselect it', async () => {
    const { activation, book, enter, view, resumed } = rig();
    enter({ id: 'source', workspacePath: '/project', isWorking: false, view: view(1) });
    enter({ id: 'cold', workspacePath: '/other', isWorking: false, idle: { kind: 'asleep' } } as unknown as Tab);
    activation.activate('source'); activation.activate('cold');
    activation.openPreview('source', 10, 'Home', 'https://example.com/', '/project');
    const selected = activation.selection;
    resumed().resolve(); await Promise.resolve(); await Promise.resolve();
    expect(activation.selection).toEqual(selected);
    activation.disposePreviews();
    expect(activation.selection).toBeUndefined(); expect(book.previews.size).toBe(0);
  });

  it('closes previews when the source returns to Projects and selects a live fallback when it is removed', () => {
    const { activation, book, enter, view } = rig();
    const source = enter({ id: 'source', workspacePath: '/project', isWorking: false, view: view(1) });
    enter({ id: 'other', workspacePath: '/other', isWorking: false, view: view(2) });
    activation.openPreview('source', 10, 'Home', 'https://example.com/', '/project');
    book.setWorkspace(source, undefined); activation.reconcilePreviews();
    expect(activation.selection).toEqual({ kind: 'tab', id: 'source' }); expect(book.previews.size).toBe(0);
    book.setWorkspace(source, '/project'); activation.openPreview('source', 10, 'Home', 'https://example.com/', '/project');
    book.rekey(source, 'renamed');
    expect([...book.previews.values()][0]?.sourceId).toBe('renamed');
    book.remove('renamed'); activation.reconcilePreviews();
    expect(activation.selection).toEqual({ kind: 'tab', id: 'other' });
  });

  it('runs in one order: cover dropped, warmed, selected, presented, the warm ended, Settings followed, the band rested, then everyone told', () => {
    const { book, activation, log, enter, view } = rig();
    enter({ id: 'home', isWorking: false, view: view(1) });
    enter({ id: 'a', workspacePath: '/p/a', isWorking: false, view: view(2) });
    book.select('home');
    activation.activate('a', 'click');
    expect(book.selectedId).toBe('a');
    expect(log).toEqual([
      'pressed:a', 'drop-cover', 'warm:a', 'present:selected=a', 'forget-warm:a', 'follow-settings:home',
      'expand:band', 'activity:a', 'tabs-changed', 'persist', 'on-screen', 'shown:click',
    ]);
  });

  it('tells a Tab that was cold which Project it holds, after Settings has followed', () => {
    const { book, activation, log, enter, view } = rig();
    enter({ id: 'home', isWorking: false, view: view(1) });
    enter({ id: 'cold', workspacePath: '/p/cold', isWorking: false });
    book.select('home');
    activation.activate('cold');
    expect(log.slice(5, 8)).toEqual(['follow-settings:home', 'assign:cold', 'expand:band']);
  });

  it('on the Tab already selected asks for its frame again and changes nothing else (ONL-3121)', () => {
    const { book, activation, log, requested, enter, view } = rig();
    enter({ id: 'a', isWorking: false, view: view(2) });
    book.select('a');
    activation.activate('a');
    expect(log).toEqual(['pressed:a', 'present:selected=a']);
    expect(requested).toEqual(['a']);
  });

  it('reconciles a watched Tab without exposing its loading ground', () => {
    const { book, activation, log, requested, enter, view } = rig();
    enter({ id: 'home', isWorking: false, view: view(1) });
    enter({ id: 'a', isWorking: false, view: view(2), firstPaint: { kind: 'waiting', run: 1 } });
    book.select('home');
    activation.activate('a');
    expect(log).not.toContain('reveal:a');
    expect(log).toContain('present:selected=a');
    expect(requested).toEqual([]);
  });

  it('acknowledges `done` in the record (ONL-2364)', () => {
    const { activation, enter, view } = rig();
    const tab = enter({ id: 'a', workspacePath: '/p/a', isWorking: false, status: 'done', view: view(2) });
    activation.activate('a');
    expect(tab.status).toBeUndefined();
  });

  it('on a Tab that is gone does nothing', () => {
    const { activation, log } = rig();
    activation.activate('gone');
    expect(log).toEqual([]);
  });
});

describe('a Preview torn off by drag', () => {
  const dropped = { by: 'drag', at: { x: 320, y: 180, width: 1100, height: 760 } } as const;
  const detaches = (log: string[]): string[] => log.filter(event => event.startsWith('detach:'));
  const open = () => {
    const parts = rig();
    parts.enter({ id: 'source', workspacePath: '/project', isWorking: false, view: parts.view(1) });
    parts.activation.activate('source');
    parts.activation.openPreview('source', 10, 'Home', 'https://example.com/', '/project');
    return { ...parts, id: parts.activation.selection!.id };
  };

  it('places its window at the drop point, where the toolbar button keeps the centred default', () => {
    const { activation, id, log } = open();
    activation.actOnPreview(id, { kind: 'detach' }, dropped);
    activation.openPreview('source', 11, 'About', 'https://example.com/about', '/project');
    const byControl = activation.selection!.id;
    activation.actOnPreview(byControl, { kind: 'detach' });
    expect(detaches(log)).toEqual([`detach:${id}:320,180`, `detach:${byControl}:centred`]);
  });

  it('on a Preview already in a window creates no second window', () => {
    const { activation, id, log } = open();
    activation.actOnPreview(id, { kind: 'detach' }, dropped);
    activation.actOnPreview(id, { kind: 'detach' }, { ...dropped, at: { ...dropped.at, x: 900 } });
    expect(detaches(log)).toEqual([`detach:${id}:320,180`]);
  });

  it('on a Preview a quit already disposed does nothing and throws nothing', () => {
    const { activation, book, id, log } = open();
    activation.actOnPreview(id, { kind: 'detach' }, dropped);
    activation.disposePreviews();
    expect(log).toContain(`dispose:${id}`);
    expect(() => { activation.actOnPreview(id, { kind: 'detach' }, { ...dropped, at: { ...dropped.at, x: 900 } }); }).not.toThrow();
    expect(detaches(log)).toEqual([`detach:${id}:320,180`]);
    expect(book.previews.size).toBe(0);
  });

  it('leaves the selection on its source Tab, and closing its window ends the Preview', () => {
    const { activation, book, id, log } = open();
    activation.actOnPreview(id, { kind: 'detach' }, dropped);
    expect(activation.selection).toEqual({ kind: 'tab', id: 'source' });
    expect(book.previews.has(id)).toBe(true);
    activation.closePreview(id);
    expect(book.previews.size).toBe(0);
    expect(activation.selection).toEqual({ kind: 'tab', id: 'source' });
    expect(log).toContain(`dispose:${id}`);
  });

  it('closes with the source Tab it was opened from', () => {
    const { activation, book, id, log } = open();
    activation.actOnPreview(id, { kind: 'detach' }, dropped);
    book.remove('source');
    activation.reconcilePreviews();
    expect(book.previews.size).toBe(0);
    expect(log).toContain(`dispose:${id}`);
  });
});

describe('a press on a sleeping Tab', () => {
  const idle = () => ({ wake: async () => undefined, sleep: async () => undefined, isFrozen: () => false });

  it('wakes it first and is named as waking until it is awake, then goes through as a press', async () => {
    const { book, activation, log, enter, view, resumed } = rig();
    enter({ id: 'home', isWorking: false, view: view(1) });
    enter({ id: 'a', workspacePath: '/p/a', isWorking: false, view: view(2), idle: idle() });
    book.select('home');
    activation.activate('a', 'hotkey_jump');
    expect(activation.wakingTabId).toBe('a');
    expect(log).toEqual(['pressed:a', 'activity:a', 'resume:a']);
    expect(book.selectedId).toBe('home');
    resumed().resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(activation.wakingTabId).toBeUndefined();
    expect(book.selectedId).toBe('a');
    expect(log.at(-1)).toBe('shown:hotkey_jump');
  });

  it("the person's press still lands when an agent brings another Tab forward while it wakes", async () => {
    const { book, activation, enter, view, resumed } = rig();
    enter({ id: 'home', isWorking: false, view: view(1) });
    enter({ id: 'a', workspacePath: '/p/a', isWorking: false, view: view(2), idle: idle() });
    enter({ id: 'b', workspacePath: '/p/b', isWorking: false, view: view(3) });
    book.select('home');
    activation.activate('a', 'click');
    activation.activate('b', 'agent');
    expect(book.selectedId).toBe('home');
    resumed().resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(book.selectedId).toBe('a');
  });

  it('is dropped when another press came while it was waking', async () => {
    const { book, activation, log, enter, view, resumed } = rig();
    enter({ id: 'home', isWorking: false, view: view(1) });
    enter({ id: 'a', workspacePath: '/p/a', isWorking: false, view: view(2), idle: idle() });
    enter({ id: 'b', workspacePath: '/p/b', isWorking: false, view: view(3) });
    book.select('home');
    activation.activate('a');
    const wake = resumed();
    activation.activate('b');
    expect(activation.wakingTabId).toBeUndefined();
    wake.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(book.selectedId).toBe('b');
    expect(log.filter((line) => line === 'warm:a')).toEqual([]);
  });

  it('a wake that fails discards the view and presses again, unless the Tab is busy', async () => {
    const { book, activation, log, enter, view, resumed } = rig();
    enter({ id: 'home', isWorking: false, view: view(1) });
    enter({ id: 'a', workspacePath: '/p/a', isWorking: false, view: view(2), idle: idle() });
    const busy = enter({ id: 'b', workspacePath: '/p/b', isWorking: true, view: view(3), idle: idle() });
    book.select('home');
    activation.activate('a');
    resumed().reject(new Error('CDP refused'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(log).toContain('teardown:a');
    expect(book.selectedId).toBe('a');
    activation.activate('b');
    resumed().reject(new Error('CDP refused'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(log).not.toContain('teardown:b');
    expect(book.selectedId).toBe('a');
    expect(busy.idle).toBeDefined();
  });

  it("holds an agent's reveal only while the person's wake is still under way: not once its Tab closed, nor after the wake failed", async () => {
    const { book, activation, enter, view, resumed } = rig();
    enter({ id: 'home', isWorking: false, view: view(1) });
    enter({ id: 'a', workspacePath: '/p/a', isWorking: false, view: view(2), idle: idle() });
    const busy = enter({ id: 'b', workspacePath: '/p/b', isWorking: true, view: view(3), idle: idle() });
    enter({ id: 'c', workspacePath: '/p/c', isWorking: false, view: view(4) });
    book.select('home');
    activation.activate('a', 'click');
    expect(activation.holdsAgentReveals).toBe(true);
    activation.activate('c', 'agent');
    expect(book.selectedId).toBe('home');
    book.remove('a');
    resumed().resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(activation.holdsAgentReveals).toBe(false);
    activation.activate('c', 'agent');
    expect(book.selectedId).toBe('c');
    activation.activate('b', 'click');
    resumed().reject(new Error('CDP refused'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(busy.idle).toBeDefined();
    expect(activation.holdsAgentReveals).toBe(false);
    activation.activate('home', 'click');
    activation.activate('c', 'agent');
    expect(book.selectedId).toBe('c');
  });

  it('says when anything but an agent brings a Tab forward: a press, a chord, a new or a closed Tab', () => {
    const { book, activation, enter, view } = rig();
    let switched = 0;
    observePersonSwitchingTab(() => {
      switched += 1;
    });
    enter({ id: 'a', workspacePath: '/p/a', isWorking: false, view: view(2) });
    enter({ id: 'b', workspacePath: '/p/b', isWorking: false, view: view(3) });
    book.select('a');
    activation.activate('b', 'agent');
    expect(switched).toBe(0);
    activation.activate('a', 'click');
    activation.activate('b', 'tab_created');
    activation.activate('a', 'tab_closed');
    observePersonSwitchingTab(undefined);
    expect(switched).toBe(3);
  });

  it("says when an agent's reveal brings a Tab forward, and not for a press", () => {
    const { book, activation, enter, view } = rig();
    let brought = 0;
    observeAgentBringingTab(() => {
      brought += 1;
    });
    enter({ id: 'a', workspacePath: '/p/a', isWorking: false, view: view(2) });
    enter({ id: 'b', workspacePath: '/p/b', isWorking: false, view: view(3) });
    book.select('a');
    activation.activate('b', 'agent');
    activation.activate('a', 'click');
    observeAgentBringingTab(undefined);
    expect(brought).toBe(1);
  });
});

describe('the Project a Tab brings in front of the person (ONL-3621)', () => {
  afterEach(() => {
    resetProjectOpened();
  });

  it('records the open when the person reaches the Tab, and not when another Tab closing moved the selection', () => {
    const opened: string[] = [];
    observeProjectOpened((workspacePath) => { opened.push(workspacePath); });
    const { activation, enter, view } = rig();
    enter({ id: 'a', workspacePath: '/p/open-a', isWorking: false, view: view(2) });
    enter({ id: 'b', workspacePath: '/p/open-b', isWorking: false, view: view(3) });
    activation.activate('b', 'tab_closed');
    expect(opened).toEqual([]);
    activation.activate('a', 'click');
    expect(opened).toEqual(['/p/open-a']);
  });

  it('records nothing for the projects-list Tab, which holds no Project', () => {
    const opened: string[] = [];
    observeProjectOpened((workspacePath) => { opened.push(workspacePath); });
    const { activation, enter, view } = rig();
    enter({ id: 'home', isWorking: false, view: view(2) });
    activation.activate('home', 'click');
    expect(opened).toEqual([]);
  });
});
