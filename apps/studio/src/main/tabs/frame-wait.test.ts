import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, jest, mock } from 'bun:test';
import type { BaseWindow, WebContentsView } from 'electron';
import { IPC_SEND } from '@studio/events';
import { ViewFrameWait } from './frame-wait.js';
import { fromMainFrame, reportPresented } from './test-support.js';
import { frameOwnerFor, observeFrameOwner } from './frame-owner.js';
import type { WebContents } from 'electron';

function fixture(observeOwner = false) {
  jest.useFakeTimers();
  const answers: ((image: { isEmpty(): boolean }) => void)[] = [];
  const contents = Object.assign(new EventEmitter(), {
    id: 3536, ipc: new EventEmitter(), isDestroyed: () => false, send: mock(),
    capturePage: mock(() => new Promise<{ isEmpty(): boolean }>(resolve => { answers.push(resolve); })),
  });
  const window = new EventEmitter();
  if (observeOwner) observeFrameOwner(contents as unknown as WebContents);
  const wait = new ViewFrameWait({ webContents: contents } as unknown as WebContentsView, window as BaseWindow, mock());
  const effects = () => ({ timeoutMs: 45_000, painted: mock(), failed: mock(), ready: mock(), gone: mock(), overdue: mock() });
  return { contents, window, wait, effects, draw: async (index: number) => {
    answers[index]?.({ isEmpty: () => false });
    await Promise.resolve();
  } };
}

afterEach(() => jest.useRealTimers());

describe('one frame wait belongs to a view', () => {
  it('rejects outgoing reports and queued readiness across navigation until the new document reports', async () => {
    const { wait, effects, contents, draw } = fixture(true);
    const policy = effects();
    wait.ensure('first', policy).request();
    contents.emit('dom-ready');
    contents.ipc.emit(IPC_SEND.uiReady, fromMainFrame(contents));
    const old = contents.send.mock.calls.at(-1)![1];
    contents.emit('did-start-navigation', {}, 'about:blank', false, true);
    contents.ipc.emit(IPC_SEND.uiReady, fromMainFrame(contents));
    contents.ipc.emit(IPC_SEND.tabPresented, fromMainFrame(contents), old);
    await draw(0);
    expect(policy.painted).not.toHaveBeenCalled();
    contents.emit('dom-ready');
    const current = contents.send.mock.calls.at(-1)![1];
    expect(current).not.toBe(old);
    contents.ipc.emit(IPC_SEND.tabPresented, fromMainFrame(contents), old);
    expect(policy.painted).not.toHaveBeenCalled();
    contents.ipc.emit(IPC_SEND.tabPresented, fromMainFrame(contents), current);
    expect(policy.painted).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps the committed document owner on same-document navigation', () => {
    const { wait, effects, contents } = fixture(true);
    const policy = effects();
    wait.ensure('first', policy);
    contents.emit('dom-ready');
    const owner = frameOwnerFor(contents as unknown as WebContents).request();
    contents.emit('did-start-navigation', {}, 'about:blank#page', true, true);
    contents.ipc.emit(IPC_SEND.tabPresented, fromMainFrame(contents), owner);
    expect(policy.painted).toHaveBeenCalledTimes(1);
  });

  it('completes the first frame on its renderer report even before capture answers, exactly once', async () => {
    const { wait, effects, contents, draw } = fixture();
    const policy = effects();
    wait.ensure('first', policy).request();
    reportPresented(contents);
    expect(policy.painted).toHaveBeenCalledTimes(1);
    await draw(0);
    reportPresented(contents);
    expect(policy.painted).toHaveBeenCalledTimes(1);
    expect(contents.capturePage).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('ignores a cancelled cold capture and waits for the replacement operation report', async () => {
    const { wait, effects, contents, draw } = fixture();
    const cancelled = effects();
    const first = wait.ensure('first', cancelled);
    first.request();
    first.cancel();
    const replacement = effects();
    wait.ensure('first', replacement).request();
    await draw(0);
    await draw(1);
    expect(cancelled.painted).not.toHaveBeenCalled();
    expect(replacement.painted).not.toHaveBeenCalled();
    reportPresented(contents);
    expect(replacement.painted).toHaveBeenCalledTimes(1);
    expect(cancelled.painted).not.toHaveBeenCalled();
  });

  it('ensures the same operation and listener set without duplicating captures or timers', () => {
    const { wait, effects, contents, window } = fixture();
    const policy = effects();
    const first = wait.ensure('first', policy);
    const same = wait.ensure('first', effects());
    expect(same).toBe(first);
    first.request();
    same.request();
    expect(contents.capturePage).toHaveBeenCalledTimes(1);
    expect(contents.listenerCount('did-start-navigation')).toBe(1);
    expect(contents.listenerCount('destroyed')).toBe(1);
    expect(contents.ipc.listenerCount(IPC_SEND.uiReady)).toBe(1);
    expect(jest.getTimerCount()).toBe(1);
    contents.ipc.emit(IPC_SEND.uiReady, fromMainFrame(contents));
    expect(policy.ready).toHaveBeenCalledTimes(1);
    first.cancel();
    expect(contents.listenerCount('destroyed')).toBe(0);
    expect(window.listenerCount('closed')).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('invalidates old-size answers and immediately requests a shared current-size capture', async () => {
    const { wait, effects, contents, draw } = fixture();
    const firstPolicy = effects();
    const first = wait.ensure('first', firstPolicy);
    first.request();
    jest.advanceTimersByTime(5_000);
    const presentationPolicy = { ...effects(), timeoutMs: 15_000 };
    const presentation = wait.ensure('presentation', presentationPolicy);
    presentation.request();
    expect(contents.capturePage).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1_000);
    first.restart();
    first.request();
    expect(contents.capturePage).toHaveBeenCalledTimes(2);
    await draw(0);
    expect(firstPolicy.painted).not.toHaveBeenCalled();
    expect(presentationPolicy.painted).not.toHaveBeenCalled();
    await draw(1);
    expect(firstPolicy.painted).not.toHaveBeenCalled();
    expect(presentationPolicy.painted).not.toHaveBeenCalled();
    reportPresented(contents);
    expect(firstPolicy.painted).toHaveBeenCalledTimes(1);
    expect(presentationPolicy.painted).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(60_000);
    expect(firstPolicy.failed).not.toHaveBeenCalled();
    expect(presentationPolicy.failed).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps each existing timeout origin while sharing one earliest-deadline timer', () => {
    const { wait, effects } = fixture();
    const firstPolicy = effects();
    const first = wait.ensure('first', firstPolicy);
    first.request();
    jest.advanceTimersByTime(5_000);
    const presentationPolicy = { ...effects(), timeoutMs: 15_000 };
    wait.ensure('presentation', presentationPolicy).request();
    jest.advanceTimersByTime(1_000);
    first.restart();
    first.request();
    jest.advanceTimersByTime(13_999);
    expect(presentationPolicy.failed).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(presentationPolicy.failed).toHaveBeenCalledTimes(1);
    expect(firstPolicy.failed).not.toHaveBeenCalled();
    jest.advanceTimersByTime(25_000);
    expect(firstPolicy.overdue).toHaveBeenCalledTimes(1);
    expect(firstPolicy.failed).not.toHaveBeenCalled();
    jest.advanceTimersByTime(6_000);
    expect(firstPolicy.failed).toHaveBeenCalledTimes(1);
  });

  it('cancels a presentation without cancelling the surviving first-frame observation', async () => {
    const { wait, effects, draw, contents } = fixture();
    const firstPolicy = effects();
    const presentationPolicy = effects();
    wait.ensure('first', firstPolicy).request();
    wait.ensure('presentation', presentationPolicy).cancel();
    await draw(0);
    expect(firstPolicy.painted).not.toHaveBeenCalled();
    reportPresented(contents);
    expect(firstPolicy.painted).toHaveBeenCalledTimes(1);
    expect(presentationPolicy.painted).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('rejects a cancelled warm answer after a new operation takes the same view', async () => {
    const { wait, effects, draw } = fixture();
    const warmPolicy = effects();
    const warm = wait.ensure('warm', warmPolicy);
    warm.request();
    warm.cancel();
    const selectedPolicy = effects();
    wait.ensure('presentation', selectedPolicy).request();
    await draw(0);
    expect(warmPolicy.painted).not.toHaveBeenCalled();
    expect(selectedPolicy.painted).not.toHaveBeenCalled();
    await draw(1);
    expect(selectedPolicy.painted).toHaveBeenCalledTimes(1);
  });

  it('starts a fresh capture when presentation takes over a background warm', async () => {
    const { wait, effects, contents, draw } = fixture();
    const warmPolicy = { ...effects(), timeoutMs: 20_000 };
    const warm = wait.ensure('warm', warmPolicy);
    warm.request();
    jest.advanceTimersByTime(5_000);
    const presentationPolicy = { ...effects(), timeoutMs: 15_000 };
    wait.ensure('presentation', presentationPolicy).request();
    warm.cancel();
    expect(contents.capturePage).toHaveBeenCalledTimes(2);
    await draw(0);
    expect(presentationPolicy.painted).not.toHaveBeenCalled();
    await draw(1);
    expect(presentationPolicy.painted).toHaveBeenCalledTimes(1);
    expect(warmPolicy.painted).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('disposes every policy on destruction and never applies its late answer', async () => {
    const { wait, effects, contents, window, draw } = fixture();
    const policy = effects();
    wait.ensure('first', policy).request();
    contents.emit('destroyed');
    wait.ensure('presentation', effects()).request();
    await draw(0);
    jest.advanceTimersByTime(60_000);
    expect(contents.capturePage).toHaveBeenCalledTimes(1);
    expect(policy.gone).toHaveBeenCalledTimes(1);
    expect(policy.painted).not.toHaveBeenCalled();
    expect(policy.failed).not.toHaveBeenCalled();
    expect(window.listenerCount('closed')).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });
});
