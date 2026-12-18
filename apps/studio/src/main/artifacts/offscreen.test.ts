import { EventEmitter } from 'node:events';
import { expect, it, mock, spyOn } from 'bun:test';
import * as electron from 'electron';
import { createOffscreenRenderer } from './offscreen.js';
import { artifactsSession } from './session.js';
import { frontmostStudioWindow, isAuxiliaryWindow } from '../window/host.js';

const size = { width: 1000, height: 625 };
const url = 'data:text/html,preview';
const navigationEvents = ['will-navigate', 'will-redirect', 'will-frame-navigate'];

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((done) => { resolve = done; });
  return { promise, resolve };
}

function windowFake(options: Electron.BrowserWindowConstructorOptions) {
  let dead = false;
  let identity: object | undefined;
  const destroyed = deferred<void>();
  const image = { isEmpty: () => false } as Electron.NativeImage;
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => dead,
    setZoomFactor: mock(() => {}),
    setWebRTCIPHandlingPolicy: mock((_policy: string) => {}),
    setWindowOpenHandler: mock((_handler: () => { action: string }) => { expect(isAuxiliaryWindow(identity)).toBe(true); }),
    loadURL: mock(async (_url: string) => {}),
    executeJavaScript: mock(async (_script: string) => {}),
    capturePage: mock(async () => image),
  });
  const window = {
    options, contents, destroyed,
    webContents: contents as unknown as Electron.WebContents,
    isDestroyed: () => dead,
    destroy: mock(() => { dead = true; destroyed.resolve(); }),
    setContentSize: mock((_width: number, _height: number) => {}),
    show: mock(() => {}), showInactive: mock(() => {}), focus: mock(() => {}),
    moveTop: mock(() => {}), restore: mock(() => {}),
  };
  identity = window;
  return window;
}

function pool(idleMs = 30_000, onCreate: (window: ReturnType<typeof windowFake>) => void = () => {}) {
  const windows: ReturnType<typeof windowFake>[] = [];
  const withOffscreenContents = createOffscreenRenderer((options) => {
    const window = windowFake(options);
    windows.push(window);
    onCreate(window);
    return window as unknown as Electron.BrowserWindow;
  }, idleMs);
  return { windows, withOffscreenContents };
}

function expectNoLeaseListeners(contents: EventEmitter) {
  for (const event of navigationEvents) expect(contents.listenerCount(event)).toBe(0);
}

it('releases an aborted offscreen capture before its late pixels return', async () => {
  const { windows, withOffscreenContents } = pool();
  const controller = new AbortController();
  const started = deferred<void>();
  const pixels = deferred<string>();
  const pending = withOffscreenContents('text', size, url, 1000, async () => {
    started.resolve();
    return pixels.promise;
  }, controller.signal);
  await started.promise;
  controller.abort(new Error('capture cancelled'));
  await expect(pending).rejects.toThrow('capture cancelled');
  expect(windows[0]?.destroy).toHaveBeenCalledTimes(1);
  expect(await withOffscreenContents('text', size, url, 1000, async () => 'new pixels')).toBe('new pixels');
  pixels.resolve('stale pixels');
  expect(windows[0]?.contents.loadURL).not.toHaveBeenCalled();
});

it('holds the lease through deferred rendering and blank reset, then reuses the healthy window', async () => {
  const rendering = deferred<string>();
  const resetting = deferred<void>();
  const resetStarted = deferred<void>();
  const { windows, withOffscreenContents } = pool();
  let active!: () => boolean;
  const first = withOffscreenContents('text', size, url, 1000, async (_contents, current) => {
    active = current;
    return rendering.promise;
  });
  const window = windows[0]!;
  window.contents.loadURL.mockImplementation(async () => { resetStarted.resolve(); await resetting.promise; });
  await expect(withOffscreenContents('text', size, url, 1000, async () => '')).rejects.toThrow('busy');
  rendering.resolve('pixels');
  await resetStarted.promise;
  expect(active()).toBe(true);
  await expect(withOffscreenContents('text', size, url, 1000, async () => '')).rejects.toThrow('busy');
  resetting.resolve();
  expect(await first).toBe('pixels');
  expect(active()).toBe(false);
  expectNoLeaseListeners(window.contents);
  expect(await withOffscreenContents('text', { width: 200, height: 70 }, url, 1000, async () => 'next')).toBe('next');
  expect(windows).toHaveLength(1);
  expect(window.contents.loadURL.mock.calls.map(([destination]) => destination)).toEqual(['about:blank', 'about:blank']);
  expect(window.setContentSize).toHaveBeenLastCalledWith(200, 70);
  expect(window.destroy).not.toHaveBeenCalled();
  expectNoLeaseListeners(window.contents);
});

it.each(['load', 'readiness', 'capture'] as const)('destroys on a stalled %s and fences its late continuation from the next lease', async (stage) => {
  const pending = deferred<void>();
  const started = deferred<void>();
  const finished = deferred<void>();
  const { windows, withOffscreenContents } = pool(30_000, (window) => {
    const wait = async () => { started.resolve(); await pending.promise; };
    if (stage === 'load') window.contents.loadURL.mockImplementation(wait);
    if (stage === 'readiness') window.contents.executeJavaScript.mockImplementation(wait);
    if (stage === 'capture') window.contents.capturePage.mockImplementation(async () => { await wait(); return { isEmpty: () => false } as Electron.NativeImage; });
  });
  let expired!: () => boolean;
  const old = withOffscreenContents('text', size, url, 20, async (contents, active) => {
    expired = active;
    try {
      await contents.loadURL(url);
      if (!active()) return;
      await contents.executeJavaScript('ready');
      if (!active()) return;
      await contents.capturePage();
    } finally { finished.resolve(); }
  });
  const timedOut = expect(old).rejects.toThrow('timeout');
  await started.promise;
  await timedOut;
  const previous = windows[0]!;
  expect(previous.destroy).toHaveBeenCalledTimes(1);
  expect(expired()).toBe(false);
  expectNoLeaseListeners(previous.contents);
  const nextRender = deferred<string>();
  const nextStarted = deferred<void>();
  let nextActive!: () => boolean;
  const next = withOffscreenContents('text', size, url, 1000, async (_contents, active) => {
    nextActive = active;
    nextStarted.resolve();
    return nextRender.promise;
  });
  await nextStarted.promise;
  pending.resolve();
  await finished.promise;
  expect(nextActive()).toBe(true);
  if (stage !== 'capture') expect(previous.contents.capturePage).not.toHaveBeenCalled();
  nextRender.resolve('next pixels');
  expect(await next).toBe('next pixels');
  expect(previous.contents.loadURL.mock.calls.map(([destination]) => destination)).toEqual([url]);
  expect(windows[1]!.destroy).not.toHaveBeenCalled();
  expectNoLeaseListeners(windows[1]!.contents);
});

it('does not blank or release a replacement when an uncooperative render resolves after timeout', async () => {
  const pending = deferred<string>();
  const { windows, withOffscreenContents } = pool();
  await expect(withOffscreenContents('text', size, url, 10, () => pending.promise)).rejects.toThrow('timeout');
  const nextRender = deferred<string>();
  const nextStarted = deferred<void>();
  let nextActive!: () => boolean;
  const next = withOffscreenContents('text', size, url, 1000, async (_contents, active) => {
    nextActive = active;
    nextStarted.resolve();
    return nextRender.promise;
  });
  await nextStarted.promise;
  pending.resolve('too late');
  await pending.promise;
  expect(nextActive()).toBe(true);
  nextRender.resolve('next');
  expect(await next).toBe('next');
  expect(windows[0]!.contents.loadURL).not.toHaveBeenCalled();
  expect(windows[0]!.destroy).toHaveBeenCalledTimes(1);
  expect(windows[1]!.destroy).not.toHaveBeenCalled();
});

it.each(['render', 'reset'] as const)('destroys and removes lease listeners after a %s failure', async (stage) => {
  const { windows, withOffscreenContents } = pool(30_000, (window) => {
    if (stage === 'reset') window.contents.loadURL.mockRejectedValue(new Error('reset failed'));
  });
  await expect(withOffscreenContents('text', size, url, 1000, async () => {
    if (stage === 'render') throw new Error('render failed');
    return 'pixels';
  })).rejects.toThrow(`${stage} failed`);
  expect(windows[0]!.destroy).toHaveBeenCalledTimes(1);
  expectNoLeaseListeners(windows[0]!.contents);
  expect(await withOffscreenContents('text', size, url, 1000, async () => {
    windows[1]!.contents.loadURL.mockResolvedValue(undefined);
    return 'replacement';
  })).toBe('replacement');
  expect(windows).toHaveLength(2);
});

it('counts a blank reset against the deadline and ignores its late completion', async () => {
  const reset = deferred<void>();
  const resetStarted = deferred<void>();
  const { windows, withOffscreenContents } = pool(30_000, (window) => {
    window.contents.loadURL.mockImplementation(async () => { resetStarted.resolve(); await reset.promise; });
  });
  const first = withOffscreenContents('text', size, url, 20, async () => 'pixels');
  const timedOut = expect(first).rejects.toThrow('timeout');
  await resetStarted.promise;
  await timedOut;
  expect(windows[0]!.destroy).toHaveBeenCalledTimes(1);
  expectNoLeaseListeners(windows[0]!.contents);
  const nextRender = deferred<string>();
  const nextStarted = deferred<void>();
  const next = withOffscreenContents('text', size, url, 1000, async () => {
    nextStarted.resolve();
    return nextRender.promise;
  });
  await nextStarted.promise;
  reset.resolve();
  nextRender.resolve('next');
  expect(await next).toBe('next');
  expect(windows[1]!.destroy).not.toHaveBeenCalled();
});

it('counts construction against the deadline without starting an expired render', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(100);
  try {
    const { windows, withOffscreenContents } = pool(30_000, () => { clock.mockReturnValue(201); });
    const render = mock(async () => 'pixels');
    await expect(withOffscreenContents('text', size, url, 100, render)).rejects.toThrow('timeout');
    expect(render).not.toHaveBeenCalled();
    expect(windows[0]!.destroy).toHaveBeenCalledTimes(1);
    expectNoLeaseListeners(windows[0]!.contents);
  } finally { clock.mockRestore(); }
});

it('removes only lease navigation listeners, and never carries an old URL into a reused lease', async () => {
  const { windows, withOffscreenContents } = pool();
  const permanent = mock(() => {});
  for (const destination of [url, `${url}-next`]) {
    await withOffscreenContents('text', size, destination, 1000, async () => {
      const contents = windows[0]!.contents;
      if (contents.listenerCount('will-navigate') === 1) contents.on('will-navigate', permanent);
      for (const event of ['will-navigate', 'will-redirect']) {
        const preventDefault = mock(() => {});
        contents.emit(event, { preventDefault }, destination);
        expect(preventDefault).not.toHaveBeenCalled();
        contents.emit(event, { preventDefault }, 'https://example.test');
        expect(preventDefault).toHaveBeenCalledTimes(1);
      }
      const preventDefault = mock(() => {});
      contents.emit('will-frame-navigate', { preventDefault, isMainFrame: true, url: 'https://example.test' });
      expect(preventDefault).toHaveBeenCalledTimes(1);
    });
    expect(windows[0]!.contents.listeners('will-navigate')).toEqual([permanent]);
    expect(windows[0]!.contents.listenerCount('will-redirect')).toBe(0);
    expect(windows[0]!.contents.listenerCount('will-frame-navigate')).toBe(0);
  }
});

it('keeps session and scale confinement and registers hidden windows before installing guest policies', async () => {
  const { windows, withOffscreenContents } = pool();
  const lookups = electron as unknown as { BaseWindow: { getAllWindows(): unknown[]; getFocusedWindow(): unknown } };
  const product = {} as Electron.BaseWindow;
  const all = spyOn(lookups.BaseWindow, 'getAllWindows').mockImplementation(() => [...windows, product]);
  const focused = spyOn(lookups.BaseWindow, 'getFocusedWindow').mockImplementation(() => windows.at(-1) ?? null);
  try {
    for (const key of ['artifact-1x', 'text', 'artifact-2x']) {
      await withOffscreenContents(key, size, url, 1000, async () => {
        expect(frontmostStudioWindow()).toBe(product);
        const contents = windows.at(-1)!.contents;
        expect(contents.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({ action: 'deny' });
        if (key !== 'text') {
          const preventDefault = mock(() => {});
          contents.emit('will-frame-navigate', { preventDefault, isMainFrame: false, url: 'https://example.test' });
          expect(preventDefault).toHaveBeenCalledTimes(1);
        }
        return 'pixels';
      });
    }
    expect(windows).toHaveLength(3);
    expect(windows[0]!.isDestroyed()).toBe(true);
    expect(windows[1]!.isDestroyed()).toBe(true);
    for (const window of windows) {
      expect(isAuxiliaryWindow(window)).toBe(true);
      expect(window.options).toMatchObject({ show: false, focusable: false });
      expect(window.options.webPreferences).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, webSecurity: true, webviewTag: false, disableDialogs: true });
      expect(window.options.webPreferences?.preload).toBeUndefined();
      for (const method of [window.show, window.showInactive, window.focus, window.moveTop, window.restore]) expect(method).not.toHaveBeenCalled();
    }
    expect(windows[0]!.options.webPreferences?.session).toBe(artifactsSession());
    expect(windows[1]!.options.webPreferences?.partition).toBe('studio-preview-text');
    expect(windows[1]!.options.webPreferences?.session).toBeUndefined();
    expect(windows[2]!.options.webPreferences?.session).toBe(artifactsSession());
    expect(windows[2]!.options.webPreferences?.offscreen).toEqual({ deviceScaleFactor: 2 });
    expect(windows[2]!.contents.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp');
  } finally { all.mockRestore(); focused.mockRestore(); }
});

it('destroys an idle production pool window and constructs a fresh renderer afterwards', async () => {
  const { windows, withOffscreenContents } = pool(5);
  await withOffscreenContents('text', size, url, 1000, async () => 'pixels');
  expect(windows[0]!.destroy).not.toHaveBeenCalled();
  await windows[0]!.destroyed.promise;
  expect(windows[0]!.destroy).toHaveBeenCalledTimes(1);
  await withOffscreenContents('text', size, url, 1000, async () => 'next');
  expect(windows).toHaveLength(2);
});
