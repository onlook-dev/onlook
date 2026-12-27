import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, jest, spyOn } from 'bun:test';
import type { WebContentsView } from 'electron';
import { IPC_EMIT, IPC_SEND } from '@studio/events';
import * as pageLifecycle from '../canvas/cdp.js';
import * as errors from '../errors/index.js';
import * as gpu from '../gpu/index.js';
import { TabBook } from './book.js';
import { testSelection } from './selection.test-support.js';
import { SPARE_IDLE_MS } from './spare.js';
import { TAB_FIRST_PAINT_TIMEOUT_MS } from './paint.js';
import { SlotBook } from './slot-book.js';
import type { Tab } from './tab.js';
import { fromMainFrame, fromSubframe, reportPresented } from './test-support.js';
import { TabViewPool, type ViewPoolPort } from './view-pool.js';
import type { TabWindow } from './window.js';
import { frameFor } from './view-frame.js';

function fakeView(id: number, log: string[] = []) {
  let destroyed = false;
  const contents = Object.assign(new EventEmitter(), {
    id,
    ipc: new EventEmitter(),
    isDestroyed: () => destroyed,
    close: () => { destroyed = true; log.push(`close:${String(id)}`); },
    loadFile: async () => undefined,
    loadURL: async () => undefined,
  });
  const bounds: unknown[] = [];
  const view = { webContents: contents, setBounds: (rect: unknown) => { bounds.push(rect); }, setVisible: () => undefined };
  return { view: view as unknown as WebContentsView, contents, bounds };
}

function rig(onPhase?: ViewPoolPort['viewPhase']) {
  const log: string[] = [];
  const phases: Parameters<ViewPoolPort['viewPhase']>[] = [];
  const attached: WebContentsView[] = [];
  const children: WebContentsView[] = [];
  let shownId: string | undefined;
  let wakingId: string | undefined;
  const book = new TabBook(undefined, testSelection());
  const window = {
    window: { isDestroyed: () => false },
    body: { x: 0, y: 40, width: 800, height: 560 },
    quitting: false,
    chromeContents: { id: 1, isDestroyed: () => false },
    attach: (view: WebContentsView, index?: number) => {
      attached.push(view);
      const previous = children.indexOf(view);
      if (previous !== -1) children.splice(previous, 1);
      children.splice(index ?? children.length, 0, view);
      log.push('attach');
    },
    detach: () => { log.push('detach'); },
  };
  const port: ViewPoolPort = {
    viewPhase: (...phase) => { phases.push(phase); onPhase?.(...phase); },
    shownId: () => shownId,
    wakingId: () => wakingId,
    viewReleased: (viewId) => { log.push(`released:${String(viewId)}`); },
    healthReported: (tab) => { log.push(`health-reported:${tab.id}`); },
    viewReplaced: () => undefined,
    viewDiscarded: (tab) => { log.push(`discarded:${tab.id}:view=${String(tab.view !== undefined)}:health=${String(tab.health)}`); },
    retire: (worktree) => { log.push(`retire:${worktree}`); },
    tabsChanged: () => { log.push('tabs-changed'); },
  };
  const pool = new TabViewPool(book, window as unknown as TabWindow, port);
  const enter = (id: string, viewId: number | undefined, workspacePath?: string): { tab: Tab; contents?: ReturnType<typeof fakeView>['contents'] } => {
    const tab: Tab = { id, isWorking: false, ...(workspacePath === undefined ? {} : { workspacePath }) };
    book.enter(tab);
    if (viewId === undefined) return { tab };
    const made = fakeView(viewId, log);
    pool.adopt(tab, made.view);
    return { tab, contents: made.contents };
  };
  return { book, pool, window, log, phases, attached, children, enter, show: (id: string | undefined) => { shownId = id; }, wake: (id: string | undefined) => { wakingId = id; } };
}

afterEach(() => { jest.useRealTimers(); });

describe('preparing a Tab view', () => {
  for (const placement of ['shown', 'held', 'hidden'] as const) {
    it(`adopts a ${placement} view with its placement fixed before the caller loads it`, () => {
      const { pool, enter, log } = rig();
      const { tab } = enter('new', undefined);
      const made = fakeView(9);
      made.view.setVisible = (visible) => { log.push(`visible:${String(visible)}`); };
      const create = spyOn(pool, 'newView').mockReturnValue(made.view);
      const view = pool.prepare(tab, placement);
      expect(create).toHaveBeenCalledWith(placement !== 'held');
      expect(tab.view).toBe(view);
      expect(frameFor(view).state).toEqual({ kind: 'loading', ready: false });
      expect(log).toEqual(placement === 'held' ? ['attach', 'visible:true'] : placement === 'hidden' ? ['visible:false'] : []);
      create.mockRestore();
    });
  }
});

describe('the view pool discarding a Tab\'s view', () => {
  it('goes cold in one order: the view and its health off the record, the presentation told, the view released and closed, the worktree retired, the strip told', () => {
    const { pool, log, enter } = rig();
    const { tab } = enter('a', 7, '/p/a');
    pool.setHealth(tab, 'failed');
    pool.teardown('a');
    expect(tab.view).toBeUndefined();
    expect(tab.health).toBeUndefined();
    expect(log).toEqual(['discarded:a:view=false:health=undefined', 'released:7', 'detach', 'close:7', 'retire:/p/a', 'tabs-changed']);
  });

  it('never discards the selected Tab, the one on screen, a busy one or a cold one', () => {
    const { book, pool, log, enter, show } = rig();
    const { tab } = enter('a', 7, '/p/a');
    enter('cold', undefined, '/p/cold');
    book.select('a');
    pool.teardown('a');
    book.select(undefined);
    show('a');
    pool.teardown('a');
    show(undefined);
    book.setWorking(tab, true);
    pool.teardown('a');
    pool.teardown('cold');
    pool.teardown('gone');
    expect(log).toEqual([]);
    expect(tab.view).toBeDefined();
  });

  it('leaves the worktree running while another Tab, warm or cold, still holds it (ONL-2315)', () => {
    const { pool, log, enter } = rig();
    enter('a', 7, '/p/shared');
    enter('b', 8, '/p/shared');
    pool.teardown('a');
    pool.teardown('b');
    expect(log.filter((line) => line.startsWith('retire'))).toEqual([]);
    expect(log.filter((line) => line.startsWith('close'))).toEqual(['close:7', 'close:8']);
  });

  it('destroying a view releases what was reserved for it before the view leaves the window', () => {
    const { pool, log } = rig();
    const made = fakeView(9, log);
    pool.destroyView(made.view);
    expect(log).toEqual(['released:9', 'detach', 'close:9']);
  });
});

describe('the view pool watching a view\'s health', () => {
  it('a failed load releases the view\'s reservation, tells the presentation, then the strip', () => {
    const { log, enter } = rig();
    const { tab, contents } = enter('a', 7);
    contents!.emit('did-fail-load', {}, -105, 'NAME_NOT_RESOLVED', 'file:///x', true);
    expect(tab.health).toBe('failed');
    expect(log).toEqual(['released:7', 'health-reported:a', 'tabs-changed']);
  });

  it('a finished load clears the health and tells the strip, and nothing else', () => {
    const { pool, log, enter } = rig();
    const { tab, contents } = enter('a', 7);
    pool.setHealth(tab, 'failed');
    contents!.emit('did-finish-load');
    expect(tab.health).toBeUndefined();
    expect(log).toEqual(['tabs-changed']);
    contents!.emit('did-finish-load');
    expect(log).toEqual(['tabs-changed']);
  });

  it('a main-frame navigation releases the view\'s reservation; a subframe\'s does not', () => {
    const { log, enter } = rig();
    const { contents } = enter('a', 7);
    contents!.emit('did-start-navigation', {}, 'file:///x', false, false);
    expect(log).toEqual([]);
    contents!.emit('did-start-navigation', {}, 'file:///x', false, true);
    expect(log).toEqual(['released:7']);
  });

  it('stops listening to a view the Tab no longer holds', () => {
    const { pool, log, enter } = rig();
    const { tab, contents } = enter('a', 7);
    pool.release(tab);
    contents!.emit('did-fail-load', {}, -105, 'NAME_NOT_RESOLVED', 'file:///x', true);
    expect(tab.health).toBeUndefined();
    expect(log).toEqual([]);
  });
});

describe('recovering a tab renderer', () => {
  const spies: { mockRestore(): void }[] = [];
  afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });

  function recoveryRig() {
    jest.useFakeTimers();
    const subject = rig();
    const initial = subject.enter('a', 7);
    const replacements = [fakeView(8, subject.log), fakeView(9, subject.log), fakeView(10, subject.log)];
    let next = 0;
    const create = spyOn(subject.pool, 'newView').mockImplementation(() => replacements[next++]!.view);
    const report = spyOn(errors, 'captureError').mockImplementation(() => undefined);
    const nativeReport = spyOn(errors, 'recordNativeProcessCrash').mockImplementation(() => undefined);
    spies.push(create, report, nativeReport);
    const fail = (contents = initial.contents!, reason = 'launch-failed'): void => {
      contents.emit('render-process-gone', {}, { reason, exitCode: 18 });
    };
    const ready = (contents: ReturnType<typeof fakeView>['contents']): void => {
      contents.ipc.emit(IPC_SEND.uiReady, fromMainFrame(contents));
    };
    return { ...subject, ...initial, replacements, create, report, nativeReport, fail, ready };
  }

  it('recreates a launch-failed renderer after backoff and accepts only its current ready acknowledgement', () => {
    const { tab, contents, replacements, create, report, fail, ready } = recoveryRig();
    expect(tab.lifecycle?.state.phase).toBe('creating');
    fail();
    expect(tab.lifecycle?.state.phase).toBe('retrying');
    jest.advanceTimersByTime(499);
    expect(create).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(tab.view).toBe(replacements[0]!.view);
    expect(contents!.isDestroyed()).toBe(true);
    ready(contents!);
    contents!.emit('did-finish-load');
    fail(contents!);
    expect(tab.lifecycle?.state.phase).toBe('creating');
    ready(replacements[0]!.contents);
    expect(tab.lifecycle?.state.phase).toBe('live');
    expect(tab.health).toBeUndefined();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]?.[1]).toMatchObject({ retry_reason: 'recovered', retry_attempts: 1 });
    jest.advanceTimersByTime(20_000);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('stops after two retries and leaves a failed tab that Reload recreates with a new budget', () => {
    const { tab, pool, replacements, create, report, fail, ready } = recoveryRig();
    fail();
    jest.advanceTimersByTime(500);
    fail(replacements[0]!.contents);
    jest.advanceTimersByTime(1499);
    expect(create).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    fail(replacements[1]!.contents);
    expect(tab.lifecycle?.state.phase).toBe('failed');
    ready(replacements[1]!.contents);
    replacements[1]!.contents.emit('did-finish-load');
    expect(tab.health).toBe('gone');
    expect(tab.lifecycle?.state.phase).toBe('failed');
    jest.advanceTimersByTime(30_000);
    expect(create).toHaveBeenCalledTimes(2);
    expect(report.mock.calls[0]?.[1]).toMatchObject({ retry_reason: 'exhausted', retry_attempts: 2 });
    pool.reload('a');
    expect(tab.view).toBe(replacements[2]!.view);
    ready(replacements[2]!.contents);
    expect(tab.lifecycle?.state.phase).toBe('live');
    expect(tab.health).toBeUndefined();
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('tells the launch when a Tab came up, and when it ran out of reloads (ONL-3632)', () => {
    const painted = spyOn(gpu, 'noteLaunchPainted').mockImplementation(() => undefined);
    const exhausted = spyOn(gpu, 'noteTabRecoveryExhausted').mockImplementation(() => undefined);
    spies.push(painted, exhausted);
    const { replacements, fail, ready } = recoveryRig();
    fail();
    jest.advanceTimersByTime(500);
    // Still reloading: neither a first paint nor the end of the ladder.
    expect(painted).not.toHaveBeenCalled();
    expect(exhausted).not.toHaveBeenCalled();
    ready(replacements[0]!.contents);
    expect(painted).toHaveBeenCalledTimes(1);

    const second = recoveryRig();
    second.fail();
    jest.advanceTimersByTime(500);
    second.fail(second.replacements[0]!.contents, 'crashed');
    jest.advanceTimersByTime(1500);
    second.fail(second.replacements[1]!.contents, 'crashed');
    // Reloads were spent, which is what lets a GPU crash be read from this.
    expect(exhausted.mock.calls.at(-1)).toEqual([true]);
  });

  it.each(['recovered', 'exhausted', 'cancelled'] as const)('reports a crashed retry after a launch failure once when %s', (outcome) => {
    const { pool, tab, replacements, report, nativeReport, fail, ready } = recoveryRig();
    fail();
    jest.advanceTimersByTime(500);
    fail(replacements[0]!.contents, 'crashed');
    if (outcome === 'cancelled') pool.release(tab);
    else {
      jest.advanceTimersByTime(1500);
      if (outcome === 'recovered') ready(replacements[1]!.contents);
      else fail(replacements[1]!.contents);
    }
    expect(report).not.toHaveBeenCalled();
    expect(nativeReport).toHaveBeenCalledTimes(1);
    expect(nativeReport.mock.calls[0]).toEqual([
      { process_class: 'tab', reason: 'crashed', exit_code: 18 },
      { retry_reason: outcome, retry_attempts: outcome === 'cancelled' ? 1 : 2 },
    ]);
    if (outcome === 'exhausted') {
      pool.reload('a');
      ready(replacements[2]!.contents);
      expect(nativeReport).toHaveBeenCalledTimes(1);
    }
  });

  it('does not report an already-recorded live crash again after successful Reload', () => {
    const { pool, contents, replacements, nativeReport, fail, ready } = recoveryRig();
    ready(contents!);
    fail(contents!, 'crashed');
    pool.reload('a');
    ready(replacements[0]!.contents);
    expect(nativeReport).not.toHaveBeenCalled();
  });

  it('reports a new abnormal exit during manual Reload instead of swallowing it as display context', () => {
    const { pool, contents, replacements, report, fail, ready } = recoveryRig();
    ready(contents!);
    fail(contents!, 'crashed');
    pool.reload('a');
    fail(replacements[0]!.contents, 'abnormal-exit');
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]?.[0]).toMatchObject({ message: 'tab view renderer gone: abnormal-exit' });
  });

  it('closing the tab during backoff cancels recreation and ignores late results', () => {
    const { tab, book, pool, create, report, fail, ready, contents } = recoveryRig();
    fail();
    const run = tab.lifecycle;
    book.remove('a');
    pool.destroyView(tab.view!);
    ready(contents!);
    jest.advanceTimersByTime(30_000);
    expect(run?.state.phase).toBe('gone');
    expect(create).not.toHaveBeenCalled();
    expect(report.mock.calls[0]?.[1]).toMatchObject({ retry_reason: 'cancelled', retry_attempts: 0 });
  });

  it('retries a startup crash but never automatically recreates a renderer that was already live', () => {
    const { tab, contents, replacements, create, fail, ready } = recoveryRig();
    fail(contents, 'crashed');
    jest.advanceTimersByTime(500);
    expect(create).toHaveBeenCalledTimes(1);
    ready(replacements[0]!.contents);
    fail(replacements[0]!.contents, 'crashed');
    jest.advanceTimersByTime(30_000);
    expect(create).toHaveBeenCalledTimes(1);
    expect(tab.lifecycle?.state.phase).toBe('failed');
  });

  it('healthy tabs keep the same view and never schedule recreation or a recovery report', () => {
    const { tab, contents, create, report, ready } = recoveryRig();
    const view = tab.view;
    ready(contents!);
    contents!.emit('did-finish-load');
    jest.advanceTimersByTime(30_000);
    expect(tab.lifecycle?.state.phase).toBe('live');
    expect(tab.view).toBe(view);
    expect(tab.health).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it('a replacement that never reports ready ends in recovery rather than spinning forever', () => {
    const { tab, create, report, fail } = recoveryRig();
    fail();
    jest.advanceTimersByTime(500 + TAB_FIRST_PAINT_TIMEOUT_MS);
    expect(tab.lifecycle?.state.phase).toBe('failed');
    expect(create).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]?.[1]).toMatchObject({ retry_reason: 'exhausted', retry_attempts: 1 });
  });

  it('superseding a view during backoff cancels the old owner without affecting the replacement', () => {
    const { tab, pool, create, fail, ready } = recoveryRig();
    fail();
    const old = tab.lifecycle;
    const replacement = fakeView(50);
    pool.adopt(tab, replacement.view);
    ready(replacement.contents);
    jest.advanceTimersByTime(30_000);
    expect(old?.state.phase).toBe('gone');
    expect(tab.lifecycle?.state.phase).toBe('live');
    expect(tab.view).toBe(replacement.view);
    expect(create).not.toHaveBeenCalled();
  });

  it('disposing the pool cancels an outstanding retry', () => {
    const { tab, pool, create, fail } = recoveryRig();
    fail();
    pool.dispose();
    jest.advanceTimersByTime(30_000);
    expect(tab.lifecycle?.state.phase).toBe('gone');
    expect(create).not.toHaveBeenCalled();
  });

  it('attaches a replacement that recovers in the background without replacing the selected tab', () => {
    const { book, window, enter, tab, replacements, attached, children, fail, ready } = recoveryRig();
    const other = enter('b', 50);
    const healthyView = other.tab.view;
    window.attach(healthyView!);
    fail();
    book.select('b');
    jest.advanceTimersByTime(500);
    ready(replacements[0]!.contents);
    expect(attached).toContain(replacements[0]!.view);
    expect(children).toEqual([replacements[0]!.view, healthyView!]);
    expect(book.selectedId).toBe('b');
    expect(other.tab.view).toBe(healthyView);
    expect(other.tab.health).toBeUndefined();
    book.select('a');
    expect(tab.lifecycle?.state.phase).toBe('live');
    expect(tab.view).toBe(replacements[0]!.view);
  });
});

describe('the view pool putting a Tab to sleep', () => {
  it('refuses the selected Tab, the one on screen and the one a press is waking', () => {
    const { book, pool, enter, show, wake } = rig();
    const { tab } = enter('a', 7, '/p/a');
    book.select('a');
    expect(pool.cool('a')).toBeUndefined();
    book.select(undefined);
    show('a');
    expect(pool.cool('a')).toBeUndefined();
    show(undefined);
    wake('a');
    expect(pool.cool('a')).toBeUndefined();
    expect(tab.idle).toBeUndefined();
  });
});

describe('the view pool lifecycle notification ownership', () => {
  const lifecycleSpies: { mockRestore(): void }[] = [];

  afterEach(() => {
    for (const spy of lifecycleSpies.splice(0)) spy.mockRestore();
  });

  function deferred() {
    let resolve = (): void => {};
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve: () => { resolve(); } };
  }

  function lifecycleRig(onPhase?: ViewPoolPort['viewPhase']) {
    const subject = rig(onPhase);
    const { tab, contents } = subject.enter('a', 7, '/p/a');
    const transitions: string[] = [];
    Object.assign(contents!, {
      send: (channel: string, payload: { discarded: boolean; request: number }): void => {
        expect(channel).toBe(IPC_EMIT.tabFrames);
        transitions.push(payload.discarded ? 'discard' : 'remount');
        contents!.ipc.emit(IPC_SEND.tabFramesApplied, fromMainFrame(contents!), payload.request);
      },
    });
    const lifecycle = spyOn(pageLifecycle, 'setPageLifecycleState').mockImplementation(async (_contents, state) => {
      transitions.push(state);
    });
    lifecycleSpies.push(lifecycle);
    subject.phases.length = 0;
    return { ...subject, tab, contents: contents!, transitions, lifecycle };
  }

  it('names the renderer being adopted and released, not another Tab’s renderer', () => {
    const { pool, enter, phases } = rig();
    const { tab } = enter('a', 7, '/p/a');
    const other = enter('b', 8, '/p/b');
    pool.release(tab);
    expect(phases).toEqual([[tab, 7, 'thawing'], [other.tab, 8, 'thawing'], [tab, 7, 'frozen']]);
  });

  it('accepts current-owner slots during activation when wake overtakes an in-flight freeze', async () => {
    const slots = new SlotBook();
    const { pool, tab, lifecycle } = lifecycleRig((ownerTab, owner, phase) => {
      if (phase === 'thawing') slots.adopt(ownerTab.id, owner);
      else if (phase === 'frozen') slots.freeze(ownerTab.id, owner);
      else slots.resume(ownerTab.id, owner);
    });
    const previous = { showFolder: true, rails: { left: false, right: false } };
    const updated = { showFolder: true, rails: { left: true, right: true } };
    expect(slots.record(tab.id, 7, previous)).toBe(true);
    const freezing = deferred();
    const frozen = deferred();
    let accepted = false;
    lifecycle.mockImplementation(async (_contents, phase) => {
      if (phase === 'frozen') {
        freezing.resolve();
        await frozen.promise;
      } else {
        expect(slots.record(tab.id, 6, previous)).toBe(false);
        accepted = slots.record(tab.id, 7, updated);
      }
    });
    const sleeping = pool.cool(tab.id);
    await freezing.promise;
    const waking = pool.resume(tab);
    frozen.resolve();
    await Promise.all([sleeping, waking]);
    expect(accepted).toBe(true);
    expect(slots.forTab(tab.id, 'project', true)).toEqual(updated);
  });

  it('reports frozen only after the freeze completes and live only after Frame remount acknowledgement', async () => {
    const { pool, tab, contents, phases, transitions, lifecycle } = lifecycleRig();
    const freezing = deferred();
    const frozen = deferred();
    lifecycle.mockImplementation(async (_contents, state) => {
      transitions.push(state);
      if (state === 'frozen') {
        freezing.resolve();
        await frozen.promise;
      }
    });
    const sleeping = pool.cool('a');
    await freezing.promise;
    expect(phases).toEqual([]);
    frozen.resolve();
    await sleeping;
    expect(phases).toEqual([[tab, 7, 'frozen']]);
    const remounting = deferred();
    let acknowledge = (): void => {};
    Object.assign(contents, {
      send: (_channel: string, payload: { request: number }): void => {
        transitions.push('remount');
        acknowledge = () => { contents.ipc.emit(IPC_SEND.tabFramesApplied, fromMainFrame(contents), payload.request); };
        remounting.resolve();
      },
    });
    const waking = pool.resume(tab);
    expect(phases).toEqual([[tab, 7, 'frozen'], [tab, 7, 'thawing']]);
    await remounting.promise;
    expect(phases).toEqual([[tab, 7, 'frozen'], [tab, 7, 'thawing'], [tab, 7, 'thawing']]);
    acknowledge();
    await waking;
    expect(phases).toEqual([[tab, 7, 'frozen'], [tab, 7, 'thawing'], [tab, 7, 'thawing'], [tab, 7, 'live']]);
    expect(transitions).toEqual(['discard', 'frozen', 'active', 'remount']);
    expect(tab.idle).toBeUndefined();
  });

  it.each(['closed', 'replaced view', 'replaced Tab'] as const)('does not publish live when a delayed wake loses its %s owner', async (change) => {
    const { book, pool, tab, phases, lifecycle } = lifecycleRig();
    await pool.cool('a');
    const activating = deferred();
    const active = deferred();
    lifecycle.mockImplementation(async (_contents, state) => {
      if (state === 'active') {
        activating.resolve();
        await active.promise;
      }
    });
    const waking = pool.resume(tab);
    await activating.promise;
    expect(phases).toEqual([[tab, 7, 'frozen'], [tab, 7, 'thawing'], [tab, 7, 'thawing']]);
    if (change === 'closed') {
      pool.teardown('a');
      book.remove('a');
    } else if (change === 'replaced view') {
      pool.release(tab);
      pool.adopt(tab, fakeView(8).view);
    } else {
      book.remove('a');
      const replacement: Tab = { id: 'a', workspacePath: '/p/a', isWorking: false };
      book.enter(replacement);
      pool.adopt(replacement, tab.view!);
    }
    const beforeCompletion = [...phases];
    active.resolve();
    if (change === 'closed') await expect(waking).rejects.toThrow('tab closed while changing Frame lifetime');
    else await waking;
    expect(phases).toEqual(beforeCompletion);
    expect(phases.some(([, , phase]) => phase === 'live')).toBe(false);
    if (change === 'replaced view') expect(tab.view?.webContents.id).toBe(8);
    if (change === 'replaced Tab') expect(book.tabById('a')).not.toBe(tab);
  });

  it('does not report an old owner frozen when its in-flight freeze completes after replacement', async () => {
    const { pool, tab, phases, lifecycle } = lifecycleRig();
    const freezing = deferred();
    const frozen = deferred();
    lifecycle.mockImplementation(async (_contents, state) => {
      if (state === 'frozen') {
        freezing.resolve();
        await frozen.promise;
      }
    });
    const sleeping = pool.cool('a');
    await freezing.promise;
    pool.release(tab);
    pool.adopt(tab, fakeView(8).view);
    const beforeCompletion = [...phases];
    frozen.resolve();
    await sleeping;
    expect(phases).toEqual(beforeCompletion);
    expect(tab.view?.webContents.id).toBe(8);
  });

  it('keeps rapid resumes thawing until their shared wake finishes without duplicating the thaw', async () => {
    const { pool, tab, phases, transitions, lifecycle } = lifecycleRig();
    await pool.cool('a');
    const activating = deferred();
    const active = deferred();
    lifecycle.mockImplementation(async (_contents, state) => {
      transitions.push(state);
      if (state === 'active') {
        activating.resolve();
        await active.promise;
      }
    });
    const first = pool.resume(tab);
    await activating.promise;
    const second = pool.resume(tab);
    expect(phases).toEqual([[tab, 7, 'frozen'], [tab, 7, 'thawing'], [tab, 7, 'thawing'], [tab, 7, 'thawing']]);
    active.resolve();
    await Promise.all([first, second]);
    expect(phases.filter(([, , phase]) => phase === 'live')).toEqual([[tab, 7, 'live'], [tab, 7, 'live']]);
    expect(transitions).toEqual(['discard', 'frozen', 'active', 'remount']);
    expect(tab.idle).toBeUndefined();
  });
});

describe('the spare view', () => {
  function withSpare() {
    jest.useFakeTimers();
    const subject = rig();
    const made = fakeView(21, subject.log);
    Object.assign(subject.pool, { newView: () => made.view });
    Object.assign(subject.book, { isUsable: () => true });
    subject.pool.arm();
    jest.advanceTimersByTime(SPARE_IDLE_MS);
    return { ...subject, made };
  }

  it('is minted once armed, joins every broadcast, and is sized with the Tabs', () => {
    const { pool, enter, made } = withSpare();
    enter('a', 7);
    expect(pool.everyRenderer().map((contents) => contents.id)).toEqual([1, 7, 21]);
    expect(pool.viewRoles().map((entry) => entry.role)).toEqual(['band', 'tab', 'spare']);
    const body = { x: 0, y: 40, width: 1000, height: 700 };
    pool.resize(body);
    expect(made.bounds.at(-1)).toEqual(body);
  });

  it('keeps a parked spare unpainted until promotion even when it acknowledges readiness', () => {
    const { pool, made } = withSpare();
    made.contents.ipc.emit(IPC_SEND.uiReady, fromSubframe(made.contents));
    made.contents.ipc.emit(IPC_SEND.uiReady, fromMainFrame(made.contents));
    expect(frameFor(made.view).ready).toBe(true);
    expect(frameFor(made.view).drawable).toBe(false);
    made.contents.ipc.emit(IPC_SEND.tabPresented, fromSubframe(made.contents), 0);
    expect(frameFor(made.view).drawable).toBe(false);
    reportPresented(made.contents);
    const spare = pool.takeSpare();
    expect(spare).toBeDefined();
    expect(frameFor(spare!.view).drawable).toBe(false);
    expect(made.contents.ipc.listenerCount(IPC_SEND.tabPresented)).toBe(0);
    expect(pool.takeSpare()).toBeUndefined();
  });

  it('is not painted on a subframe\'s report alone', () => {
    const { pool, made } = withSpare();
    made.contents.ipc.emit(IPC_SEND.uiReady, fromSubframe(made.contents));
    const spare = pool.takeSpare();
    expect(spare).toBeDefined();
    expect(frameFor(spare!.view).ready).toBe(false);
  });

  it('is destroyed, not kept, when the pool is disposed for quit (ONL-2254)', () => {
    const { pool, log } = withSpare();
    pool.dispose();
    expect(log).toEqual(['released:21', 'detach', 'close:21']);
    expect(pool.takeSpare()).toBeUndefined();
  });
});
