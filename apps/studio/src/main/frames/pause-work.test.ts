import { expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { NativeImage, Session, WebContents } from 'electron';
import { activityFor } from './activity.js';
import { watchGuest } from './index.js';
import { createFramePicture, rememberFramePicture } from './picture.js';

function fixture() {
  let captures = 0;
  let encodes = 0;
  let surveys = 0;
  let attached = false;
  const debuggerPort = Object.assign(new EventEmitter(), {
    isAttached: () => attached,
    attach: () => { attached = true; },
    detach: () => { attached = false; debuggerPort.emit('detach'); },
    sendCommand: async (method: string) => {
      if (method === 'Debugger.pause') debuggerPort.emit('message', {}, 'Debugger.paused');
    },
  });
  const bitmap = Buffer.alloc(4096);
  bitmap.writeUInt32LE(0xff00ff00, 2048);
  const image = {
    isEmpty: () => false,
    getSize: () => ({ width: 800, height: 600 }),
    toBitmap: () => bitmap,
    toDataURL: () => { encodes += 1; return 'picture'; },
    crop: () => ({ resize: () => image }),
  } as unknown as NativeImage;
  const owner = { isDestroyed: () => false, send: () => {} } as unknown as WebContents;
  const session = {} as Session;
  const guest = Object.assign(new EventEmitter(), {
    id: 1, session, hostWebContents: owner,
    getType: () => 'webview', getURL: () => 'http://localhost:3000/',
    isDestroyed: () => false, isLoading: () => false, isBeingCaptured: () => false,
    getOSProcessId: () => 100,
    mainFrame: { framesInSubtree: [{ frameTreeNodeId: 1, osProcessId: 100, detached: false }] },
    setZoomFactor: () => {}, setWindowOpenHandler: () => {}, sendInputEvent: () => {},
    executeJavaScriptInIsolatedWorld: async () => true,
    capturePage: async () => { captures += 1; return image; },
    debugger: debuggerPort,
  }) as unknown as WebContents;
  const activity = activityFor(guest, () => { surveys += 1; return [guest]; });
  watchGuest(guest, { docIdForGuest: () => undefined, frameForGuest: () => undefined, markDirty: () => {}, loaded: () => {} });
  const picture = createFramePicture(() => guest, contents => { const snapshot = activity.snapshot(); return contents === guest && snapshot.paused ? snapshot.thumbnail : undefined; }, () => session);
  return { guest, owner, activity, picture, captures: () => captures, encodes: () => encodes, surveys: () => surveys };
}

it('loading and reloading Frames perform zero captures and zero encodes until pausing', async () => {
  const test = fixture();
  try {
    for (let index = 0; index < 30; index++) {
      test.guest.emit('did-start-navigation', { isMainFrame: true });
      test.guest.emit('did-start-loading');
      test.guest.emit('did-stop-loading');
    }
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(test.captures()).toBe(0);
    expect(test.encodes()).toBe(0);
    expect(await test.activity.setIdle(true)).toEqual({ paused: true, thumbnail: 'picture' });
    expect(test.captures()).toBe(1);
    expect(test.encodes()).toBe(1);
    for (let index = 0; index < 30; index++) await test.activity.setIdle(true);
    expect(test.captures()).toBe(1);
    expect(test.encodes()).toBe(1);
  } finally {
    test.guest.emit('destroyed');
  }
});

it('one pause capture supplies both the idle picture and the retained wake picture', async () => {
  const test = fixture();
  try {
    await test.activity.setIdle(true);
    expect(await test.picture(test.owner, { webContentsId: 1 })).toBe('picture');
    await test.activity.setIdle(false);
    expect(await test.picture(test.owner, { webContentsId: 1 })).toBe('picture');
    expect(test.captures()).toBe(1);
    expect(test.encodes()).toBe(1);
  } finally {
    test.guest.emit('destroyed');
  }
});

it('a pause joins an in-flight resize picture without another capture or encode', async () => {
  const test = fixture();
  let complete: () => void = () => {};
  let started: () => void = () => {};
  const captureStarted = new Promise<void>(resolve => { started = resolve; });
  const waiting = new Promise<void>(resolve => { complete = resolve; });
  const capture = test.guest.capturePage.bind(test.guest);
  test.guest.capturePage = async (...args) => { started(); await waiting; return capture(...args); };
  try {
    const resize = rememberFramePicture(test.guest);
    await captureStarted;
    const pausing = test.activity.setIdle(true);
    await Promise.resolve();
    complete();
    expect(await resize).toBe('picture');
    expect(await pausing).toEqual({ paused: true, thumbnail: 'picture' });
    expect(test.captures()).toBe(1);
    expect(test.encodes()).toBe(1);
  } finally {
    complete();
    test.guest.emit('destroyed');
  }
});

it('native pause busy checks and transitions reuse the current sharing survey', async () => {
  const test = fixture();
  try {
    await test.activity.setIdle(true);
    await test.activity.setIdle(false);
    await test.activity.setIdle(true);
    expect(test.surveys()).toBe(1);
    expect(test.captures()).toBe(2);
    expect(test.encodes()).toBe(2);
  } finally {
    test.guest.emit('destroyed');
  }
});
