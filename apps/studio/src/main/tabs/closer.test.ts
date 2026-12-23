import { describe, expect, it } from 'bun:test';
import type { WebContentsView } from 'electron';
import { IPC_EMIT } from '@studio/events';
import { TabBook } from './book.js';
import { testSelection } from './selection.test-support.js';
import { TabCloser, type TabCloserPort } from './closer.js';
import type { TabPresentation } from './presentation.js';
import type { Tab } from './tab.js';
import type { TabViewPool } from './view-pool.js';
import { TabViewLifecycle } from './view-lifecycle.js';

function rig(options: { confirm?: boolean; confirmClose?: TabCloserPort['confirmClose']; flushDraft?: TabCloserPort['flushDraft'] } = {}) {
  const log: string[] = [];
  let shownId: string | undefined;
  const book = new TabBook(undefined, testSelection());
  book.finishBoot();
  Object.assign(book, { persist: () => { log.push('persist'); } });
  const views = {
    forgetCooling: (id: string) => { log.push(`forget-cooling:${id}`); },
    destroyView: (view: WebContentsView) => { log.push(`destroy:${String(view.webContents.id)}`); },
  } as unknown as TabViewPool;
  const presentation = {
    get shownId() { return shownId; },
    forgetShown: (id: string) => { log.push(`forget-shown:${id}`); },
    forgetPresentDeadline: (id: string) => { log.push(`forget-deadline:${id}`); },
    forgetSlots: (id: string) => { log.push(`forget-slots:${id}`); },
    endWatch: (tab: Tab) => { log.push(`end-watch:${tab.id}`); },
    present: () => { log.push('present'); },
    assign: (tab: Tab) => { log.push(`assign:${tab.id}`); },
  } as unknown as TabPresentation;
  const port: TabCloserPort = {
    flushDraft: options.flushDraft,
    activate: (id, method) => { log.push(`activate:${id}:${method}`); book.select(id); },
    isAtProjectLimit: () => false,
    confirmClose: options.confirmClose ?? (async (name, losses) => { log.push(`confirm:${name}:${losses.join('+')}`); return options.confirm ?? true; }),
    retire: (worktree) => { log.push(`retire:${worktree}`); },
    tabsChanged: () => { log.push('tabs-changed'); },
  };
  const closer = new TabCloser(book, views, presentation, port);
  const enter = (id: string, viewId: number | undefined, workspacePath?: string): Tab => {
    const sent = (channel: string, payload: unknown): void => { log.push(`send:${channel}:${JSON.stringify(payload)}`); };
    const view = viewId === undefined ? undefined : ({ webContents: { id: viewId, isDestroyed: () => false, send: sent } } as unknown as WebContentsView);
    const tab: Tab = { id, isWorking: false, ...(view === undefined ? {} : { view }), ...(workspacePath === undefined ? {} : { workspacePath }) };
    book.enter(tab);
    return tab;
  };
  return { book, closer, log, enter, show: (id: string | undefined) => { shownId = id; } };
}

describe('closing a Tab', () => {
  it('a quiet close never asks: a Tab that would lose a turn stays open and names it, a quiet one closes', async () => {
    const { book, closer, log, enter, show } = rig();
    enter('home', 1);
    book.setWorking(enter('a', 2, '/p/a'), true);
    enter('b', 3, '/p/b');
    book.select('home');
    show('home');
    expect(await closer.closeQuietly('a', 'agent')).toEqual({ closed: false, losses: ['turn'] });
    expect(await closer.closeQuietly('b', 'agent')).toEqual({ closed: true });
    expect(book.tabIds).toEqual(['home', 'a']);
    expect(log.some((line) => line.startsWith('confirm:'))).toBe(false);
  });

  it('a quiet close leaves a Tab the person is already being asked about to their answer, and does not wait for it', async () => {
    let answer: (close: boolean) => void = () => undefined;
    const { book, closer, enter, show } = rig({ confirmClose: () => new Promise((resolve) => { answer = resolve; }) });
    enter('home', 1);
    book.setWorking(enter('a', 2, '/p/a'), true);
    book.select('home');
    show('home');
    const asking = closer.requestClose('a', 'close_button');
    expect(await closer.closeQuietly('a', 'agent')).toEqual({ closed: false, losses: [], underway: 'asking-person' });
    answer(false);
    expect(await asking).toBe(false);
    expect(book.tabIds).toEqual(['home', 'a']);
  });

  it('a quiet close of a Tab already closing while its drafts save says so, and does not wait for it', async () => {
    let saved: () => void = () => undefined;
    const { book, closer, enter, show } = rig({ flushDraft: () => new Promise((resolve) => { saved = resolve; }) });
    enter('home', 1);
    enter('a', 2, '/p/a');
    book.select('home');
    show('home');
    const closing = closer.requestClose('a', 'close_button');
    expect(await closer.closeQuietly('a', 'agent')).toEqual({ closed: false, losses: [], underway: 'saving-drafts' });
    saved();
    expect(await closing).toBe(true);
    expect(book.tabIds).toEqual(['home']);
  });

  it('closing the last failed project cancels its retry and opens Projects with a new renderer', () => {
    const { book, closer, enter, log } = rig();
    const tab = enter('a', 7, '/p/a');
    book.select('a');
    const lifecycle = new TabViewLifecycle(7, {
      isCurrent: () => true, recreate: () => 8, changed: () => undefined, report: () => undefined,
    });
    Object.assign(tab, { lifecycle });
    lifecycle.rendererGone(7, 'launch-failed', 18);
    const pieces = closer as unknown as { views: TabViewPool; presentation: TabPresentation };
    Object.assign(pieces.views, { release: () => { lifecycle.close(); } });
    Object.assign(pieces.presentation, { viewDiscarded: () => undefined });
    closer.close('a');
    expect(lifecycle.state.phase).toBe('gone');
    expect(tab.workspacePath).toBeUndefined();
    expect(log).toContain('destroy:7');
    expect(log).toContain('activate:a:tab_closed');
    expect(log.some((entry) => entry.startsWith('send:'))).toBe(false);
  });

  it('a background Tab: forgets what was kept for it, destroys its view, stops its session, tells the strip, persists', () => {
    const { book, closer, log, enter, show } = rig();
    enter('home', 1);
    enter('a', 2, '/p/a');
    book.select('home');
    show('home');
    closer.close('a');
    expect(book.tabIds).toEqual(['home']);
    expect(log).toEqual(['forget-shown:a', 'forget-deadline:a', 'forget-slots:a', 'end-watch:a', 'forget-cooling:a', 'destroy:2', 'retire:/p/a', 'tabs-changed', 'persist']);
  });

  it('a Tab still cold has no view to destroy: the record and the chip go, and its session stops', () => {
    const { book, closer, log, enter, show } = rig();
    enter('home', 1);
    enter('cold', undefined, '/p/cold');
    book.select('home');
    show('home');
    closer.close('cold');
    expect(book.hasTab('cold')).toBe(false);
    expect(book.tabIds).toEqual(['home']);
    expect(log).toEqual(['forget-shown:cold', 'forget-deadline:cold', 'forget-slots:cold', 'end-watch:cold', 'forget-cooling:cold', 'retire:/p/cold', 'tabs-changed', 'persist']);
  });

  it('the selected Tab: the last Tab in the order is selected in its place, and the press does the telling', () => {
    const { book, closer, log, enter } = rig();
    enter('home', 1);
    enter('a', 2, '/p/a');
    enter('b', 3, '/p/b');
    book.select('a');
    closer.close('a', 'hotkey');
    expect(log.slice(-3)).toEqual(['retire:/p/a', 'activate:b:tab_closed', 'persist']);
    expect(log).not.toContain('tabs-changed');
    expect(book.selectedId).toBe('b');
  });

  it('remembers where a Tab sat among the Project Tabs, and spends that place once (ONL-3621)', () => {
    const { book, closer, enter, show } = rig();
    enter('home', 1);
    enter('a', 2, '/p/a');
    enter('b', 3, '/p/b');
    enter('c', 4, '/p/c');
    book.select('home');
    show('home');
    closer.close('b');
    expect(closer.takeClosedPlace('/p/b')).toBe(1);
    expect(closer.takeClosedPlace('/p/b')).toBeUndefined();
    expect(closer.canReopen).toBe(false);
  });

  it('the Tab on screen, with another selected behind it, brings the selected one on screen (ONL-3121)', () => {
    const { book, closer, log, enter, show } = rig();
    enter('home', 1);
    enter('a', 2, '/p/a');
    book.select('home');
    show('a');
    closer.close('a');
    expect(log.slice(-3)).toEqual(['present', 'tabs-changed', 'persist']);
  });

  it('keeps the session of a worktree another Tab still holds (ONL-2315)', () => {
    const { book, closer, log, enter } = rig();
    enter('home', 1);
    enter('a', 2, '/p/shared');
    enter('b', 3, '/p/shared');
    book.select('home');
    closer.close('a');
    expect(log.filter((line) => line.startsWith('retire'))).toEqual([]);
  });

  it('the only Tab leaves its Project and stays: the view is kept, told to go home, and assigned again', () => {
    const { book, closer, log, enter } = rig();
    const tab = enter('a', 2, '/p/a');
    book.select('a');
    closer.close('a');
    expect(book.tabIds).toEqual(['a']);
    expect('workspacePath' in tab).toBe(false);
    expect(log).toEqual([
      'retire:/p/a', 'tabs-changed', 'persist',
      `send:${IPC_EMIT.chromeActionForwarded}:${JSON.stringify({ tabId: 'a', slot: 'folder', closing: true })}`,
      'assign:a',
    ]);
  });

  it('a Tab already gone is nothing to close', () => {
    const { closer, log } = rig();
    closer.close('gone');
    expect(log).toEqual([]);
  });
});

describe('asking before a close', () => {
  it('joins a second close while confirming and permits a new confirmation after cancellation', async () => {
    const confirmations: ReturnType<typeof Promise.withResolvers<boolean>>[] = [];
    const { book, closer, enter } = rig({ confirmClose: () => {
      const confirmation = Promise.withResolvers<boolean>();
      confirmations.push(confirmation);
      return confirmation.promise;
    } });
    enter('home', 1);
    const tab = enter('a', 2, '/p/a');
    book.setWorking(tab, true);
    const first = closer.requestClose('a');
    expect(closer.requestClose('a')).toBe(first);
    expect(confirmations).toHaveLength(1);
    confirmations[0]!.resolve(false);
    expect(await first).toBe(false);
    expect(book.hasTab('a')).toBe(true);
    const second = closer.requestClose('a');
    expect(closer.requestClose('a')).toBe(second);
    expect(confirmations).toHaveLength(2);
    confirmations[1]!.resolve(true);
    expect(await second).toBe(true);
    expect(book.hasTab('a')).toBe(false);
  });
  it('keeps the recovered Project open when its pending close is cancelled', async () => {
    const confirmation = Promise.withResolvers<boolean>();
    const flushed: number[] = [];
    const { book, closer, enter, log } = rig({ confirmClose: () => confirmation.promise, flushDraft: async (contents) => { flushed.push(contents.id); } });
    const tab = enter('a', 2, '/p/a');
    book.setWorking(tab, true);
    const closing = closer.requestClose('a');
    Object.assign(tab, { view: { webContents: { id: 3, isDestroyed: () => false, send: () => undefined } } });
    confirmation.resolve(false);
    expect(await closing).toBe(false);
    expect(tab.workspacePath).toBe('/p/a');
    expect(tab.view?.webContents.id).toBe(3);
    expect(flushed).toEqual([]);
    expect(log.some((line) => line.startsWith('destroy'))).toBe(false);
  });

  it('keeps the confirmed close when recovery replaces the same Project renderer', async () => {
    const confirmation = Promise.withResolvers<boolean>();
    const flushed: number[] = [];
    const { book, closer, enter } = rig({ confirmClose: () => confirmation.promise, flushDraft: async (contents) => { flushed.push(contents.id); } });
    enter('home', 1);
    const tab = enter('a', 2, '/p/a');
    book.setWorking(tab, true);
    const closing = closer.requestClose('a');
    Object.assign(tab, { view: { webContents: { id: 3, isDestroyed: () => false, send: () => undefined } } });
    expect(closer.requestClose('a')).toBe(closing);
    confirmation.resolve(true);
    expect(await closing).toBe(true);
    expect(flushed).toEqual([3]);
    expect(book.hasTab('a')).toBe(false);
  });

  it('flushes the recovered renderer without cancelling an in-flight close', async () => {
    const completions: (() => void)[] = [];
    const flushed: number[] = [];
    const { book, closer, enter, log } = rig({ flushDraft: (contents) => {
      flushed.push(contents.id);
      return new Promise<void>((resolve) => { completions.push(resolve); });
    } });
    enter('home', 1);
    const tab = enter('a', 2, '/p/a');
    const closing = closer.requestClose('a');
    Object.assign(tab, { view: { webContents: { id: 3, isDestroyed: () => false, send: () => undefined } } });
    expect(closer.requestClose('a')).toBe(closing);
    completions[0]!();
    await Promise.resolve();
    expect(flushed).toEqual([2, 3]);
    expect(book.hasTab('a')).toBe(true);
    completions[1]!();
    expect(await closing).toBe(true);
    expect(book.hasTab('a')).toBe(false);
    expect(log).toContain('destroy:3');
  });

  it('flushes a pending draft before retiring either the final Tab or a sibling', async () => {
    for (const last of [false, true]) {
      let complete!: () => void;
      const held = new Promise<void>((resolve) => { complete = resolve; });
      const { book, closer, log, enter } = rig({ flushDraft: () => held });
      if (!last) enter('home', 1);
      enter('a', 2, '/p/a');
      const closing = closer.requestClose('a');
      expect(closer.requestClose('a')).toBe(closing);
      expect(book.hasTab('a')).toBe(true);
      expect(log).toEqual([]);
      complete();
      expect(await closing).toBe(true);
      expect(last ? book.tabById('a')?.workspacePath === undefined : !book.hasTab('a')).toBe(true);
      expect(log.some((line) => line.startsWith('retire'))).toBe(true);
    }
  });

  it('does not close a replacement Project when an outgoing draft flush completes late', async () => {
    let complete!: () => void;
    const held = new Promise<void>((resolve) => { complete = resolve; });
    const { book, closer, log, enter } = rig({ flushDraft: () => held });
    const tab = enter('a', 2, '/p/a');
    const closing = closer.requestClose('a');
    book.setWorkspace(tab, '/p/replacement');
    complete();
    expect(await closing).toBe(true);
    expect(book.tabById('a')?.workspacePath).toBe('/p/replacement');
    expect(log).toEqual([]);
  });

  it('owns a new close request when the same Tab switches Projects during a flush', async () => {
    const completions: (() => void)[] = [];
    const { book, closer, enter } = rig({ flushDraft: () => new Promise<void>((resolve) => { completions.push(resolve); }) });
    const tab = enter('a', 2, '/p/a');
    const first = closer.requestClose('a');
    book.setWorkspace(tab, '/p/replacement');
    const second = closer.requestClose('a');
    expect(first === second).toBe(false);
    completions[0]!();
    await first;
    expect(tab.workspacePath).toBe('/p/replacement');
    completions[1]!();
    await second;
    expect(tab.workspacePath).toBeUndefined();
  });
  it('closes at once when nothing would be lost', async () => {
    const { book, closer, log, enter } = rig();
    enter('home', 1);
    enter('a', 2, '/p/a');
    book.select('home');
    expect(await closer.requestClose('a')).toBe(true);
    expect(log.some((line) => line.startsWith('confirm'))).toBe(false);
    expect(book.hasTab('a')).toBe(false);
  });

  it('asks while the Tab is working, and `Wait` keeps the Tab and its view', async () => {
    const { book, closer, log, enter } = rig({ confirm: false });
    enter('home', 1);
    const tab = enter('a', 2, '/p/a');
    book.setWorking(tab, true);
    book.select('home');
    expect(await closer.requestClose('a')).toBe(false);
    expect(log.filter((line) => line.startsWith('confirm'))).toHaveLength(1);
    expect(book.hasTab('a')).toBe(true);
    expect(log.some((line) => line.startsWith('destroy'))).toBe(false);
  });

  it('closes on `Close`, and a Tab that went while the question was up is nothing to close (ONL-2315)', async () => {
    const { book, closer, log, enter } = rig({ confirm: true });
    enter('home', 1);
    const tab = enter('a', 2, '/p/a');
    book.setWorking(tab, true);
    book.select('home');
    const asked = closer.requestClose('a');
    book.remove('a');
    expect(await asked).toBe(true);
    expect(log.some((line) => line.startsWith('destroy'))).toBe(false);
  });

  it('closes every Tab on a worktree, and stops at the first `Wait`', async () => {
    const { book, closer, enter } = rig();
    enter('home', 1);
    enter('a', 2, '/p/shared');
    enter('b', 3, '/p/shared');
    book.select('home');
    expect(await closer.closeForWorkspace('/p/shared')).toBe(true);
    expect(book.tabIds).toEqual(['home']);
  });
});
