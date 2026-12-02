import { afterEach, expect, it } from 'bun:test';
import * as electron from 'electron';
import type { BrowserNode } from '@studio/events';
import { makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { resetServerBookCache } from '../server/book.js';
import { dialogParent, frontmostStudioWindow, isAuxiliaryWindow, presentPrimaryWindow } from '../window/host.js';
import { captureOffPageFrame } from './off-page.js';

const windows = electron as unknown as { BaseWindow: { getAllWindows: () => unknown[]; getFocusedWindow: () => unknown } };
const originalWindows = { ...windows.BaseWindow };

afterEach(() => {
  Object.assign(windows.BaseWindow, originalWindows);
  resetServerBookCache();
  restoreWorkspaceRoot();
});

const frame: BrowserNode = { id: 'frame', pageId: 'other', kind: 'browser', name: 'Preview', x: 0, y: 0, width: 320, height: 240, order: 0, content: { homeUrl: 'http://localhost:4173/' } };

function workspace(name: string): string {
  const root = makeWorkspaceRoot({ name });
  process.env['STUDIO_WORKSPACE_ROOT'] = root;
  resetServerBookCache();
  return root;
}

interface CaptureWindowFakeOptions {
  whileLoading?: () => void;
  attachFails?: boolean;
  image?: { empty?: boolean; width?: number; height?: number };
  url?: string;
}

/** One `BrowserWindow` a capture may ask for, recording every method the capture calls on the window itself. */
function captureWindowFake(options: CaptureWindowFakeOptions = {}) {
  const { whileLoading = () => {}, attachFails = false, image = {}, url = frame.content.homeUrl } = options;
  const calls: string[] = [];
  const dialogsAnswered: unknown[] = [];
  let listener: ((event: unknown, method: string, params?: unknown) => void) | undefined;
  let attached = false;
  const inspector = {
    attach: (): void => {
      if (attachFails) throw new Error('another client is already attached');
      attached = true;
    },
    isAttached: (): boolean => attached,
    detach: (): void => { attached = false; calls.push('detach'); },
    on: (_event: 'message', next: (event: unknown, method: string, params?: unknown) => void): void => { listener = next; },
    removeListener: (): void => { listener = undefined; },
    sendCommand: async (method: string, params?: unknown): Promise<unknown> => {
      calls.push(method);
      if (method === 'Page.handleJavaScriptDialog') dialogsAnswered.push(params);
      return undefined;
    },
  };
  const contents = {
    debugger: inspector,
    isDestroyed: () => false,
    setZoomFactor: () => undefined,
    on: () => undefined,
    setWindowOpenHandler: () => undefined,
    setWebRTCIPHandlingPolicy: () => undefined,
    getURL: () => url,
    loadURL: async (): Promise<void> => {
      // The page greets the capture with an alert; nothing may put its window on screen.
      listener?.({}, 'Page.javascriptDialogOpening', { type: 'alert', message: 'hello' });
      whileLoading();
      await Promise.resolve();
    },
    capturePage: async (): Promise<Electron.NativeImage> => ({
      isEmpty: () => image.empty === true,
      getSize: () => ({ width: image.width ?? frame.width, height: image.height ?? frame.height }),
      toPNG: () => Buffer.from('pixels'),
    } as unknown as Electron.NativeImage),
    executeJavaScriptInIsolatedWorld: async (): Promise<void> => undefined,
  };
  const window = {
    webContents: contents as unknown as Electron.WebContents,
    isDestroyed: () => false,
    destroy: () => void calls.push('destroy'),
    show: () => void calls.push('show'),
    showInactive: () => void calls.push('showInactive'),
    focus: () => void calls.push('focus'),
    moveTop: () => void calls.push('moveTop'),
    isMinimized: () => false,
    restore: () => void calls.push('restore'),
  };
  return { calls, dialogsAnswered, window: window as unknown as Electron.BrowserWindow };
}

const pixels = Buffer.from('pixels').toString('base64');

it('answers a page’s dialog through the debugger and never shows the capture window', async () => {
  const root = workspace('off-page-dialog');
  const fake = captureWindowFake();
  let options: Electron.BrowserWindowConstructorOptions | undefined;

  const result = await captureOffPageFrame(frame, root, new AbortController().signal, given => {
    options = given;
    return fake.window;
  });

  expect(result).toEqual({ ok: true, pngBase64: pixels, source: 'fresh-page' });
  expect(options).toMatchObject({ show: false, focusable: false, width: frame.width, height: frame.height });
  expect(options?.webPreferences).toMatchObject({ disableDialogs: true });
  expect(fake.dialogsAnswered).toEqual([{ accept: false }]);
  for (const call of ['show', 'showInactive', 'focus', 'moveTop', 'restore']) expect(fake.calls).not.toContain(call);
  expect(fake.calls).toContain('Page.enable');
  expect(fake.calls.filter(call => call === 'destroy')).toHaveLength(1);
  expect(fake.calls.indexOf('detach')).toBeLessThan(fake.calls.indexOf('destroy'));
});

it('still captures with the window hidden when its debugger refuses to attach', async () => {
  const root = workspace('off-page-attach-refused');
  const fake = captureWindowFake({ attachFails: true });

  const result = await captureOffPageFrame(frame, root, new AbortController().signal, () => fake.window);

  expect(result).toEqual({ ok: true, pngBase64: pixels, source: 'fresh-page' });
  expect(fake.dialogsAnswered).toEqual([]);
  expect(fake.calls).not.toContain('Page.enable');
  for (const call of ['show', 'showInactive', 'focus', 'moveTop', 'restore']) expect(fake.calls).not.toContain(call);
  expect(fake.calls.filter(call => call === 'destroy')).toHaveLength(1);
});

it('says what the fresh page did instead of blaming the Frame’s server', async () => {
  const root = workspace('off-page-image-failures');
  const cases: [CaptureWindowFakeOptions, string][] = [
    [{ image: { empty: true } }, 'rendered nothing to screenshot'],
    [{ image: { width: 100 } }, 'instead of the Frame’s saved'],
    [{ url: 'about:blank' }, 'navigated somewhere Onlook will not screenshot'],
  ];
  for (const [options, expected] of cases) {
    const fake = captureWindowFake(options);
    const result = await captureOffPageFrame(frame, root, new AbortController().signal, () => fake.window);
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining(expected) });
    expect(fake.calls.filter(call => call === 'destroy')).toHaveLength(1);
  }
});

it('refuses a saved URL or size it cannot screenshot before opening a window', async () => {
  const root = workspace('off-page-refusals');
  let opened = 0;
  const open = (): Electron.BrowserWindow => {
    opened += 1;
    return captureWindowFake().window;
  };
  const signal = new AbortController().signal;
  const refusals: [BrowserNode, string][] = [
    [{ ...frame, content: { homeUrl: 'file:///etc/hosts' } }, 'saved HTTP or HTTPS URL'],
    [{ ...frame, content: { homeUrl: 'not a url' } }, 'saved URL is invalid'],
    [{ ...frame, width: 20_000 }, 'too large or unavailable'],
  ];
  for (const [node, expected] of refusals) {
    expect(await captureOffPageFrame(node, root, signal, open)).toMatchObject({ ok: false, reason: expect.stringContaining(expected) });
  }
  expect(opened).toBe(0);
});

it('leaves every lookup for the Studio window on the Studio window while a capture is alive', async () => {
  const root = workspace('off-page-auxiliary');
  const studioCalls: string[] = [];
  const studio = { isDestroyed: () => false, isMinimized: () => true, restore: () => void studioCalls.push('restore'), focus: () => void studioCalls.push('focus') };
  const picked: { auxiliary?: boolean; frontmost?: unknown; dialog?: unknown } = {};
  const fake = captureWindowFake({ whileLoading: () => {
    picked.auxiliary = isAuxiliaryWindow(fake.window);
    picked.frontmost = frontmostStudioWindow();
    picked.dialog = dialogParent();
    presentPrimaryWindow();
  } });

  const result = await captureOffPageFrame(frame, root, new AbortController().signal, () => {
    // A freshly opened window comes back ahead of Studio's own in the window list.
    windows.BaseWindow.getAllWindows = () => [fake.window, studio];
    windows.BaseWindow.getFocusedWindow = () => null;
    return fake.window;
  });

  expect(result).toMatchObject({ ok: true });
  expect(picked.auxiliary).toBe(true);
  expect(picked.frontmost).toBe(studio);
  expect(picked.dialog).toBe(studio);
  expect(studioCalls).toEqual(['restore', 'focus']);
  expect(fake.calls).not.toContain('restore');
});
