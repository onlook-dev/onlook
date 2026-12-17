import { beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { fakeElapsed } from '@studio/fixtures';
import { EventEmitter } from 'node:events';
import electron, { type WebContents } from 'electron';
import { IPC_EMIT, IPC_INVOKE, type FrameIdleChanged, type FrameIdleRequest, type FrameIdleResult } from '@studio/events';
import { activityFor, checkFrameProcessSharing, createFrameActivity, wakeFramesServedOn, withFrameAwake } from './activity.js';
import { checkRendererSharing, invalidateRendererSharing, rendererSharing, sharingSurveys, watchRendererSharing, type GuestList } from './sharing.js';
import { installFramePolicies, registerFrameHandlers } from './index.js';
import { setViewSource } from '../window/host.js';
import { transitionPageLifecycle } from '../canvas/lifecycle.js';

let nextFrameId = 1;

beforeEach(async () => { await new Promise<void>(resolve => setImmediate(resolve)); });

function nativeRig(pid = 123, size = { width: 800, height: 600 }, shared?: WebContents[], guests?: GuestList) {
  let attached = false;
  let frozen = false;
  let destroyed = false;
  let disposed = false;
  let lostDebugger = false;
  let failFreeze = false;
  let failWake = false;
  let detachFails = false;
  let detachAt = '';
  let captured = false;
  let hostCaptured = false;
  let confirmPause = true;
  let deferred: { state: string; work: Promise<void> } | undefined;
  let captures = 0;
  let frameWalks = 0;
  const commands: string[] = [];
  const pushes: { channel: string; state: FrameIdleChanged }[] = [];
  const debuggerPort = Object.assign(new EventEmitter(), {
    isAttached: () => attached && !lostDebugger,
    attach: () => { attached = true; lostDebugger = false; },
    detach: () => {
      if (detachFails) throw new Error('Debugger is not attached to the target');
      attached = false;
      frozen = false;
      debuggerPort.emit('detach');
    },
    sendCommand: async (method: string, params?: { playbackRate: number }) => {
      const command = method === 'Animation.setPlaybackRate' ? `Animation:${params?.playbackRate}` : method;
      commands.push(command);
      if (deferred?.state === command) await deferred.work;
      // A renderer going away drops the debugger mid-freeze, while `isDestroyed()` still reads false.
      if (command === detachAt) {
        attached = false;
        frozen = false;
        debuggerPort.emit('detach');
      }
      if (method === 'Debugger.pause' && failFreeze) throw new Error('freeze failed');
      if (method === 'Debugger.disable' && failWake) throw new Error('wake failed');
      if (method === 'Debugger.pause' && confirmPause) {
        frozen = true;
        debuggerPort.emit('message', {}, 'Debugger.paused', {});
      }
      if (method === 'Debugger.disable') frozen = false;
    },
  });
  let offscreen = false;
  const trace: string[] = [];
  let resized: { width: number; height: number } | undefined;
  const bitmap = Buffer.alloc(4096);
  bitmap.writeUInt32LE(0xff00ff00, 2048);
  const image = { isEmpty: () => false, getSize: () => size, toBitmap: () => bitmap, crop: () => ({ resize: () => 'tile' }), toDataURL: () => 'thumbnail', resize: (dimensions: { width: number; height: number }) => { resized = dimensions; return { toDataURL: () => 'thumbnail' }; } };
  const frames = [{ osProcessId: pid, detached: false, frameTreeNodeId: nextFrameId++ }];
  const guest = Object.assign(new EventEmitter(), {
    id: frames[0]!.frameTreeNodeId,
    isDestroyed: () => destroyed,
    isLoading: () => false,
    isBeingCaptured: () => captured,
    getType: () => 'webview',
    getURL: () => 'http://localhost:3000/',
    hostWebContents: { isDestroyed: () => false, isBeingCaptured: () => hostCaptured, send: (channel: string, state: FrameIdleChanged) => { pushes.push({ channel, state }); } },
    getOSProcessId: () => pid,
    executeJavaScriptInIsolatedWorld: async () => { trace.push('painted'); return true; },
    sendInputEvent: (event: { type: string }) => { trace.push(event.type); },
    capturePage: async () => {
      captures += 1;
      trace.push('capture');
      if (offscreen) throw new Error('UnknownVizError');
      return image;
    },
    debugger: debuggerPort,
  }) as unknown as WebContents;
  let reads = 0;
  // A getter, not an `Object.assign` field: assign would copy the value and never throw (ONL-3455).
  Object.defineProperty(guest, 'mainFrame', {
    get: () => {
      reads += 1;
      if (disposed) throw new Error('Render frame was disposed before WebFrameMain could be accessed');
      return { framesInSubtree: frames };
    },
  });
  const registry = shared ?? [];
  registry.push(guest);
  const guestList: GuestList = guests ?? (() => { frameWalks += 1; return registry; });
  const activity = activityFor(guest, guestList);
  return {
    guest, debuggerPort, commands, activity, registry, frames, trace, pushes,
    guests: guestList,
    attached: () => attached,
    captures: () => captures,
    frameWalks: () => frameWalks,
    /** How often this guest's frame tree has been read, which one survey must do once however many Frames it judges. */
    reads: () => reads,
    /** Electron's teardown order: the frame tree goes before `destroyed` reaches a listener. */
    disposeFrameTree: () => { disposed = true; },
    /** A readable tree whose record is gone: every field on it throws, as Electron's does. */
    disposeFrameRecord: () => {
      const dead = {} as (typeof frames)[number];
      for (const field of ['detached', 'frameTreeNodeId', 'osProcessId'] as const) {
        Object.defineProperty(dead, field, {
          get: (): never => { throw new Error('Render frame was disposed before WebFrameMain could be accessed'); },
        });
      }
      frames[0] = dead;
    },
    loseDebugger: () => { lostDebugger = true; },
    detachThrows: (fails = true) => { detachFails = fails; },
    /** The renderer refuses to resume, as one whose debugger session is wedged does. */
    wakeThrows: (fails = true) => { failWake = fails; },
    /** The renderer drops the debugger whenever this command is sent, as one being torn down does. */
    detachDuring: (command: string) => { detachAt = command; },
    destroy: () => {
      destroyed = true;
      const at = registry.indexOf(guest);
      if (at >= 0) registry.splice(at, 1);
      (guest as unknown as EventEmitter).emit('destroyed');
    },
    offscreen: () => { offscreen = true; },
    onscreen: () => { offscreen = false; },
    resized: () => resized,
    frozen: () => frozen,
    fail: () => { failFreeze = true; },
    capture: () => { captured = true; },
    recordWindow: () => { captured = true; hostCaptured = true; },
    unconfirmed: () => { confirmPause = false; },
    hold: (state: string) => {
      let finish: () => void = () => {};
      deferred = { state, work: new Promise<void>((resolve) => { finish = resolve; }) };
      return finish;
    },
    defer: (state: string) => {
      let reject: (error: Error) => void = () => {};
      const work = new Promise<void>((_resolve, fail) => { reject = fail; });
      deferred = { state, work };
      return reject;
    },
  };
}

describe('native Frame lifecycle', () => {
  it('does not read a destroyed guest or push when it closes during a wake', async () => {
    const test = nativeRig();
    const host = test.guest.hostWebContents;
    Object.defineProperty(test.guest, 'hostWebContents', {
      get: () => {
        if (test.guest.isDestroyed()) throw new TypeError('Object has been destroyed');
        return host;
      },
    });
    await test.activity.setIdle(true, false, true, 0, 71);
    expect(test.pushes).toHaveLength(1);
    const finish = test.hold('Debugger.disable');
    const waking = test.activity.setIdle(false, false, true, 0, 72);
    try {
      while (!test.commands.includes('Debugger.disable')) await Promise.resolve();
      expect(() => test.destroy()).not.toThrow();
      expect(test.pushes).toHaveLength(1);
    } finally {
      finish();
      await waking;
    }
    expect(test.pushes).toHaveLength(1);
  });

  it('pushes pause and wake states to a live host', async () => {
    const test = nativeRig();
    try {
      await test.activity.setIdle(true, false, true, 0, 71);
      await test.activity.setIdle(false, false, true, 0, 72);
      expect(test.pushes).toEqual([
        { channel: IPC_EMIT.frameIdleChanged, state: { webContentsId: test.guest.id, requestId: 71, paused: true, pictureRevision: 1, thumbnail: 'thumbnail' } },
        { channel: IPC_EMIT.frameIdleChanged, state: { webContentsId: test.guest.id, requestId: 72, paused: false } },
      ]);
    } finally {
      test.destroy();
    }
  });

  it('retries a pause refused by a stale survey after an unrelated topology event', async () => {
    const test = nativeRig(1503);
    const finish = test.hold('Debugger.enable');
    try {
      const pausing = test.activity.setIdle(true);
      while (!test.commands.includes('Debugger.enable')) await Promise.resolve();
      invalidateRendererSharing();
      finish();
      await expect(pausing).rejects.toThrow('Frame renderer is shared or capturing');
      expect(test.frozen()).toBe(false);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(test.frozen()).toBe(true);
      expect(test.pushes.at(-1)?.state.paused).toBe(true);
    } finally {
      test.destroy();
    }
  });

  it('pushes a refused pause when sharing ends and removes all observations when its guest closes', async () => {
    const test = nativeRig(1501);
    const joiner = nativeRig(1501, undefined, test.registry);
    try {
      expect(await test.activity.setIdle(true, false, true, 0, 51)).toEqual({ paused: false });
      expect(test.captures()).toBe(0);
      expect(test.pushes).toEqual([]);
      const pushed = new Promise<FrameIdleChanged>(resolve => {
        const original = test.guest.hostWebContents!.send.bind(test.guest.hostWebContents);
        spyOn(test.guest.hostWebContents!, 'send').mockImplementation((channel, state) => {
          original(channel, state);
          resolve(state as FrameIdleChanged);
        });
      });
      joiner.destroy();
      invalidateRendererSharing();
      expect(await pushed).toEqual({ webContentsId: test.guest.id, requestId: 51, paused: true, pictureRevision: 1, thumbnail: 'thumbnail' });
      expect(test.pushes).toHaveLength(1);
      expect(test.pushes[0]!.channel).toBe(IPC_EMIT.frameIdleChanged);
      expect(test.frozen()).toBe(true);
      checkRendererSharing();
      checkFrameProcessSharing();
      expect(test.pushes).toHaveLength(1);
    } finally {
      test.destroy();
    }
    const walks = test.frameWalks();
    checkRendererSharing();
    checkFrameProcessSharing();
    expect(test.frameWalks() - walks).toBe(0);
  });

  it('pushes an unexpected thaw once without retrying or retaining the old freeze', async () => {
    const test = nativeRig(1502);
    try {
      await test.activity.setIdle(true, false, true, 0, 61);
      test.loseDebugger();
      test.debuggerPort.emit('detach');
      expect(test.pushes.map(push => push.state.paused)).toEqual([true, false]);
      expect(test.pushes.at(-1)!.state).toEqual({ webContentsId: test.guest.id, requestId: 61, paused: false });
      expect(test.activity.snapshot()).toEqual({ paused: false });
    } finally {
      test.destroy();
    }
  });

  it.each([0, 1])('suppresses acknowledged pictures through the registered idle IPC handler after a failed revision %i wake', async knownRevision => {
    const test = nativeRig();
    const owner = { id: 3446, mainFrame: {}, isDestroyed: () => false, isBeingCaptured: () => false, send: () => {} } as unknown as WebContents;
    Object.assign(test.guest, { id: 3445, getType: () => 'webview', hostWebContents: owner });
    const handlers = new Map<string, Parameters<typeof electron.ipcMain.handle>[1]>();
    const snapshots = spyOn(test.activity, 'snapshot');
    const registration = spyOn(electron.ipcMain, 'handle').mockImplementation((channel, handler) => { handlers.set(channel, handler); });
    const lookup = spyOn(electron.webContents, 'fromId').mockImplementation(id => id === 3445 ? test.guest : undefined);
    setViewSource({ all: () => [owner], active: () => owner });
    try {
      registerFrameHandlers();
      const handler = handlers.get(IPC_INVOKE.frameIdle)!;
      const event = { sender: owner, senderFrame: owner.mainFrame } as Electron.IpcMainInvokeEvent;
      const request = (pictureRevision: number, idle = true, moving = false): Promise<FrameIdleResult> => handler(event, { webContentsId: 3445, idle, moving, pictureRevision } satisfies FrameIdleRequest);
      expect(await request(0)).toEqual({ paused: true, pictureRevision: 1, thumbnail: 'thumbnail' });
      expect(await request(1)).toEqual({ paused: true, pictureRevision: 1 });
      expect(await request(0)).toEqual({ paused: true, pictureRevision: 1, thumbnail: 'thumbnail' });
      const pausedCommands = [...test.commands];
      const pausedFrameWalks = test.frameWalks();
      expect(pausedFrameWalks).toBeGreaterThan(0);
      for (let index = 0; index < 12; index += 1) expect(await request(1, true, index % 2 === 0)).toEqual({ paused: true, pictureRevision: 1 });
      expect(test.commands).toEqual(pausedCommands);
      expect(test.captures()).toBe(1);
      expect(test.frameWalks()).toBe(pausedFrameWalks);
      const lookups = lookup.mock.calls.length;
      expect(snapshots).not.toHaveBeenCalled();
      const commands = [...test.commands];
      const captures = test.captures();
      for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(await request(invalid)).toEqual({ paused: false });
      expect(lookup.mock.calls.length).toBe(lookups);
      expect(test.commands).toEqual(commands);
      expect(test.captures()).toBe(captures);
      const reject = test.defer('Debugger.disable');
      const waking = request(knownRevision, false);
      await Bun.sleep(0);
      reject(new Error('wake failed'));
      expect(await waking).toEqual(knownRevision === 1 ? { paused: true, pictureRevision: 1 } : { paused: true, pictureRevision: 1, thumbnail: 'thumbnail' });
      expect(snapshots).toHaveBeenCalledTimes(1);
    } finally {
      await test.activity.setIdle(false);
      lookup.mockRestore();
      registration.mockRestore();
      snapshots.mockRestore();
      setViewSource(undefined);
    }
  });

  it('installed topology events wake joined Frame and tab renderers before navigation', async () => {
    const events = new EventEmitter();
    const appOn = electron.app.on;
    electron.app.on = events.on.bind(events) as typeof appOn;
    const session = Object.assign(new EventEmitter(), {
      setPermissionRequestHandler: () => {}, setPermissionCheckHandler: () => {},
      setDevicePermissionHandler: () => {}, setDisplayMediaRequestHandler: () => {},
      webRequest: { onBeforeRequest: () => {} },
    }) as unknown as Electron.Session;
    const partition = spyOn(electron.session, 'fromPartition').mockReturnValue(session);
    const host = Object.assign(new EventEmitter(), { id: 3447, getType: () => 'window' });
    const pictured = nativeRig(3448);
    const offscreen = nativeRig(3449);
    const shell = nativeRig(3450);
    const newborn = nativeRig(0);
    const registry = [pictured.guest, offscreen.guest, shell.guest, newborn.guest];
    const shellSharing = rendererSharing(shell.guest, () => registry, 'contents');
    pictured.registry.push(newborn.guest);
    offscreen.registry.push(newborn.guest);
    const contents = spyOn(electron.webContents, 'getAllWebContents').mockReturnValue(registry);
    try {
      installFramePolicies();
      events.emit('web-contents-created', {}, host);
      for (const event of ['frame-created', 'did-frame-navigate', 'did-attach-webview', 'render-process-gone']) expect(host.listenerCount(event)).toBeGreaterThan(0);
      await new Promise<void>(resolve => setImmediate(resolve));
      await pictured.activity.setIdle(true);
      await offscreen.activity.setIdle(true, false, false);
      await transitionPageLifecycle(shell.guest, 'frozen', shellSharing);
      host.emit('frame-created');
      expect(pictured.frozen()).toBe(true);
      newborn.frames[0]!.osProcessId = 3448;
      host.emit('did-attach-webview', {}, newborn.guest);
      await new Promise<void>(resolve => setImmediate(resolve));
      await pictured.activity.setIdle(true);
      expect(pictured.frozen()).toBe(false);
      newborn.frames[0]!.osProcessId = 3449;
      host.emit('render-process-gone');
      await new Promise<void>(resolve => setImmediate(resolve));
      await offscreen.activity.setIdle(true, false, false);
      expect(offscreen.frozen()).toBe(false);
      newborn.frames[0]!.osProcessId = 3450;
      host.emit('did-attach-webview', {}, newborn.guest);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(shell.attached()).toBe(false);
    } finally {
      await pictured.activity.setIdle(false);
      await offscreen.activity.setIdle(false);
      await transitionPageLifecycle(shell.guest, 'active', shellSharing);
      host.removeAllListeners();
      events.removeAllListeners();
      contents.mockRestore();
      partition.mockRestore();
      electron.app.on = appOn;
    }
  });
  it('sends an unchanged paused picture only once per acknowledged revision', async () => {
    const test = nativeRig();
    try {
      await test.activity.setIdle(true);
      const first = test.activity.snapshot(0);
      expect(first).toEqual({ paused: true, pictureRevision: 1, thumbnail: 'thumbnail' });
      for (let index = 0; index < 12; index += 1) {
        expect(await test.activity.setIdle(true, index % 2 === 0, true, first.pictureRevision)).toEqual({ paused: true, pictureRevision: 1 });
      }
      expect(test.captures()).toBe(1);
      await test.activity.setIdle(false);
      await test.activity.setIdle(true);
      expect(test.activity.snapshot(1)).toEqual({ paused: true, pictureRevision: 2, thumbnail: 'thumbnail' });
      expect(test.activity.snapshot(0).thumbnail).toBe('thumbnail');
    } finally {
      await test.activity.setIdle(false);
    }
  });
  it('keeps screenshot-sized idle pictures intact and bounds oversized pictures', async () => {
    const crisp = nativeRig(123, { width: 780, height: 3800 });
    expect(await crisp.activity.setIdle(true)).toEqual({ paused: true, thumbnail: 'thumbnail' });
    expect(crisp.resized()).toBeUndefined();
    const bounded = nativeRig(124, { width: 8000, height: 2000 });
    expect(await bounded.activity.setIdle(true)).toEqual({ paused: true, thumbnail: 'thumbnail' });
    expect(bounded.resized()).toEqual({ width: 4096, height: 1024 });
  });
  it('pauses a Frame panned off the screen without picturing it at all', async () => {
    const test = nativeRig();
    test.offscreen();
    expect(await test.activity.setIdle(true, false, false)).toEqual({ paused: true });
    expect(test.frozen()).toBe(true);
    expect(test.trace).toEqual([]);
    expect(await test.activity.setIdle(false, false, false)).toEqual({ paused: false });
    expect(test.frozen()).toBe(false);
  });

  it('wakes a pictureless Frame that comes back on screen, and pauses it again under a picture', async () => {
    const test = nativeRig();
    test.offscreen();
    expect(await test.activity.setIdle(true, false, false)).toEqual({ paused: true });
    test.onscreen();
    expect(await test.activity.setIdle(true)).toEqual({ paused: true, thumbnail: 'thumbnail' });
    expect(test.frozen()).toBe(true);
  });

  it('keeps a Frame the user can see awake while it cannot be pictured', async () => {
    const test = nativeRig();
    test.offscreen();
    expect(await test.activity.setIdle(true)).toEqual({ paused: false });
    expect(test.frozen()).toBe(false);
    expect(test.attached()).toBe(false);
  });

  it('takes the picture with the pointer out of the page, once it has painted', async () => {
    const test = nativeRig();
    expect(await test.activity.setIdle(true)).toEqual({ paused: true, thumbnail: 'thumbnail' });
    expect(test.trace).toEqual(['mouseLeave', 'painted', 'capture']);
  });

  it('retains its debugger while frozen and releases it before capture or evaluation', async () => {
    const test = nativeRig();
    const activity = test.activity;
    expect(await activity.setIdle(true)).toEqual({ paused: true, thumbnail: 'thumbnail' });
    expect(test.attached()).toBe(true);
    expect(test.frozen()).toBe(true);
    await withFrameAwake(test.guest, async () => {
      expect(test.attached()).toBe(false);
      expect(test.frozen()).toBe(false);
      expect(test.commands).toEqual(['Debugger.enable', 'Animation:0', 'Debugger.pause', 'Runtime.evaluate', 'Debugger.disable', 'Animation:1']);
      test.debuggerPort.attach();
      await activity.setIdle(true);
      expect(test.attached()).toBe(true);
      expect(test.frozen()).toBe(false);
      test.debuggerPort.detach();
    });
    await activity.setIdle(true);
    expect(test.frozen()).toBe(true);
    await activity.setIdle(false);
    expect(test.attached()).toBe(false);
  });

  it('does not steal or detach another debugger', async () => {
    const test = nativeRig();
    test.debuggerPort.attach();
    const activity = test.activity;
    expect(await activity.setIdle(true)).toEqual({ paused: false });
    await activity.setIdle(false);
    expect(test.attached()).toBe(true);
    expect(test.commands).toEqual([]);
  });

  it('reconciles an unexpected detach and leaves a replacement debugger alone', async () => {
    const test = nativeRig();
    const activity = test.activity;
    await activity.setIdle(true);
    test.debuggerPort.detach();
    test.debuggerPort.attach();
    expect(await activity.setIdle(true)).toEqual({ paused: false });
    await Bun.sleep(300);
    expect(test.attached()).toBe(true);
    expect(test.frozen()).toBe(false);
    expect(test.commands).toEqual(['Debugger.enable', 'Animation:0', 'Debugger.pause', 'Runtime.evaluate']);
  });

  it('cleans up its own attachment when freezing fails', async () => {
    const test = nativeRig();
    test.fail();
    await expect(test.activity.setIdle(true)).rejects.toThrow('freeze failed');
    expect(test.frozen()).toBe(false);
    expect(test.attached()).toBe(false);
    expect(test.commands).toEqual(['Debugger.enable', 'Animation:0', 'Debugger.pause', 'Debugger.disable', 'Animation:1']);
  });

  it('does not suspend a renderer shared with another WebContents', async () => {
    const test = nativeRig();
    const other = nativeRig();
    test.registry.push(other.guest);
    expect(await test.activity.setIdle(true)).toEqual({ paused: false });
    expect(test.commands).toEqual([]);
    expect(test.trace).toEqual([]);
    expect(test.attached()).toBe(false);
  });

  it('leaves a guest with an active native capture awake', async () => {
    const test = nativeRig();
    test.capture();
    expect(await test.activity.setIdle(true)).toEqual({ paused: false });
    expect(test.commands).toEqual([]);
  });

  it('can pause during whole-window recording and ignores its own frames in the host tree', async () => {
    const test = nativeRig();
    const host = nativeRig(456);
    host.frames.push(...test.frames);
    test.registry.push(host.guest);
    test.recordWindow();
    expect(await test.activity.setIdle(true)).toMatchObject({ paused: true });
    await test.activity.setIdle(false);
  });

  it('wakes when another page introduces a subframe sharing its renderer', async () => {
    const test = nativeRig();
    const other = nativeRig(456);
    test.registry.push(other.guest);
    await test.activity.setIdle(true);
    other.frames.push({ osProcessId: 123, detached: false, frameTreeNodeId: nextFrameId++ });
    checkFrameProcessSharing();
    expect(await test.activity.setIdle(true)).toEqual({ paused: false });
    expect(test.activity.snapshot()).toEqual({ paused: false });
    expect(test.frozen()).toBe(false);
    expect(test.attached()).toBe(false);
  });

  it('wakes a renderer joined after the creation event without waiting for navigation', async () => {
    const test = nativeRig();
    const newborn = nativeRig(0);
    test.registry.push(newborn.guest);
    try {
      await test.activity.setIdle(true);
      checkFrameProcessSharing();
      const commands = [...test.commands];
      await Bun.sleep(300);
      expect(test.frozen()).toBe(true);
      expect(test.commands).toEqual(commands);
      newborn.frames[0]!.osProcessId = 123;
      checkFrameProcessSharing();
      const deadline = Date.now() + 1500;
      while (test.frozen() && Date.now() < deadline) await Bun.sleep(20);
      expect(test.frozen()).toBe(false);
      expect(test.attached()).toBe(false);
      expect(test.activity.snapshot()).toEqual({ paused: false });
    } finally {
      await test.activity.setIdle(false);
    }
  });

  it('wakes a pictureless offscreen renderer when a newborn joins it', async () => {
    const test = nativeRig();
    const newborn = nativeRig(0);
    test.registry.push(newborn.guest);
    test.offscreen();
    try {
      expect(await test.activity.setIdle(true, false, false)).toEqual({ paused: true });
      expect(test.captures()).toBe(0);
      checkFrameProcessSharing();
      newborn.frames[0]!.osProcessId = 123;
      checkFrameProcessSharing();
      const deadline = Date.now() + 1500;
      while (test.frozen() && Date.now() < deadline) await Bun.sleep(20);
      expect(test.frozen()).toBe(false);
      expect(test.attached()).toBe(false);
      expect(test.activity.snapshot()).toEqual({ paused: false });
      expect(test.captures()).toBe(0);
    } finally {
      await test.activity.setIdle(false, false, false);
    }
  });

  it('wakes a shared renderer immediately even during a camera gesture', async () => {
    const test = nativeRig();
    const other = nativeRig(456);
    test.registry.push(other.guest);
    await test.activity.setIdle(true);
    await test.activity.setIdle(true, true);
    other.frames.push({ osProcessId: 123, detached: false, frameTreeNodeId: nextFrameId++ });
    checkFrameProcessSharing();
    await test.activity.setIdle(true, true);
    expect(test.frozen()).toBe(false);
    expect(test.activity.snapshot()).toEqual({ paused: false });
  });

  it('coalesces sharing checks while a renderer is still waking', async () => {
    const test = nativeRig();
    await test.activity.setIdle(true);
    const refresh = spyOn(test.activity, 'refresh');
    const finish = test.hold('Debugger.disable');
    test.registry.push(nativeRig().guest);
    invalidateRendererSharing();
    try {
      checkFrameProcessSharing();
      const deadline = Date.now() + 1500;
      while (!test.commands.includes('Debugger.disable') && Date.now() < deadline) await Bun.sleep(20);
      expect(test.commands).toContain('Debugger.disable');
      await Bun.sleep(600);
      checkFrameProcessSharing();
      expect(refresh).toHaveBeenCalledTimes(1);
      finish();
      while (test.activity.snapshot().paused && Date.now() < deadline) await Bun.sleep(20);
      await Bun.sleep(20);
      expect(test.activity.snapshot()).toEqual({ paused: false });
      expect(test.captures()).toBe(1);
    } finally {
      finish();
      refresh.mockRestore();
      await test.activity.setIdle(false);
    }
  });

  it('cleans up if sharing appears while pause confirmation is pending', async () => {
    const test = nativeRig();
    test.unconfirmed();
    const pausing = test.activity.setIdle(true);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    test.registry.push(nativeRig().guest);
    checkFrameProcessSharing();
    test.debuggerPort.emit('message', {}, 'Debugger.paused', {});
    await expect(pausing).rejects.toThrow('Frame renderer is shared');
    expect(test.activity.snapshot()).toEqual({ paused: false });
    expect(test.attached()).toBe(false);
  });

  it('requires a paused event rather than accepting an armed pause request', async () => {
    const test = nativeRig();
    test.unconfirmed();
    await expect(test.activity.setIdle(true)).rejects.toThrow('Frame activity timed out');
    expect(test.activity.snapshot()).toEqual({ paused: false });
    expect(test.attached()).toBe(false);
  });

  for (const state of ['Debugger.enable', 'Animation:0', 'Debugger.pause', 'Debugger.disable', 'Animation:1']) {
    it(`leaves a replacement debugger alone when a pending ${state} command completes`, async () => {
      const test = nativeRig();
      const waking = state === 'Debugger.disable' || state === 'Animation:1';
      if (waking) await test.activity.setIdle(true);
      const finish = test.hold(state);
      const changing = test.activity.setIdle(!waking);
      try {
        await new Promise<void>((resolve) => { setImmediate(resolve); });
        expect(test.commands.at(-1)).toBe(state);
        const originalCommands = [...test.commands];
        test.debuggerPort.detach();
        test.debuggerPort.attach();
        finish();
        if (waking) expect(await changing).toEqual({ paused: false });
        else await expect(changing).rejects.toThrow('Frame debugger detached');
        expect(test.activity.snapshot(0)).toEqual({ paused: false });
        expect(test.attached()).toBe(true);
        expect(test.commands).toEqual(originalCommands);
      } finally {
        finish();
        test.destroy();
      }
    });

    it(`leaves a replacement debugger alone when a pending ${state} command rejects`, async () => {
      const test = nativeRig();
      const activity = test.activity;
      const waking = state === 'Debugger.disable' || state === 'Animation:1';
      if (waking) await activity.setIdle(true);
      const reject = test.defer(state);
      const changing = activity.setIdle(!waking);
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(test.commands.at(-1)).toBe(state);
      const originalCommands = [...test.commands];
      test.debuggerPort.detach();
      test.debuggerPort.attach();
      reject(new Error('connection replaced'));
      await expect(changing).rejects.toThrow(state === 'Debugger.pause' ? 'Frame debugger detached' : 'connection replaced');
      await activity.setIdle(false);
      expect(test.attached()).toBe(true);
      expect(test.commands).toEqual(originalCommands);
    });
  }
});

describe('a Frame leaving a canvas of paused Frames', () => {
  /** Frames on one Canvas see each other through one guest list, under one identity as `activityFor` defaults them to. */
  function fleet(count: number) {
    const registry: WebContents[] = [];
    const guests: GuestList = () => registry;
    return Array.from({ length: count }, (_value, index) => nativeRig(900 + index, undefined, registry, guests));
  }

  async function settle(): Promise<void> {
    checkRendererSharing();
    await Bun.sleep(600);
  }

  it('leaves every other paused Frame paused and pictured', async () => {
    const frames = fleet(20);
    const leaving = frames[3]!;
    const staying = frames.filter((frame) => frame !== leaving);
    try {
      for (const frame of frames) expect(await frame.activity.setIdle(true)).toMatchObject({ paused: true });
      const commandsBefore = staying.map((frame) => frame.commands.length);
      const capturesBefore = staying.map((frame) => frame.captures());

      leaving.disposeFrameTree();
      checkFrameProcessSharing();
      await settle();
      leaving.destroy();
      await settle();

      for (const [index, frame] of staying.entries()) {
        expect(frame.activity.snapshot()).toMatchObject({ paused: true, thumbnail: 'thumbnail' });
        expect(frame.frozen()).toBe(true);
        expect(frame.commands.length).toBe(commandsBefore[index]!);
        expect(frame.captures()).toBe(capturesBefore[index]!);
      }
    } finally {
      for (const frame of frames) {
        await frame.activity.setIdle(false).catch(() => undefined);
        frame.destroy();
      }
    }
  });

  it('leaves the rest paused when five are deleted at once', async () => {
    const frames = fleet(20);
    const leaving = frames.slice(8, 13);
    const staying = frames.filter((frame) => !leaving.includes(frame));
    try {
      for (const frame of frames) expect(await frame.activity.setIdle(true)).toMatchObject({ paused: true });
      const commandsBefore = staying.map((frame) => frame.commands.length);
      const capturesBefore = staying.map((frame) => frame.captures());

      for (const frame of leaving) frame.disposeFrameTree();
      checkFrameProcessSharing();
      for (const frame of leaving) frame.destroy();
      await settle();

      for (const [index, frame] of staying.entries()) {
        expect(frame.activity.snapshot()).toMatchObject({ paused: true });
        expect(frame.frozen()).toBe(true);
        expect(frame.commands.length).toBe(commandsBefore[index]!);
        expect(frame.captures()).toBe(capturesBefore[index]!);
      }
    } finally {
      for (const frame of frames) {
        await frame.activity.setIdle(false).catch(() => undefined);
        frame.destroy();
      }
    }
  });

  it('leaves the rest paused when all but one are deleted in rapid succession', async () => {
    const frames = fleet(20);
    const survivor = frames[0]!;
    try {
      for (const frame of frames) expect(await frame.activity.setIdle(true)).toMatchObject({ paused: true });
      const commandsBefore = survivor.commands.length;

      for (const frame of frames.slice(1)) {
        frame.disposeFrameTree();
        frame.destroy();
      }
      checkFrameProcessSharing();
      await settle();

      expect(survivor.activity.snapshot()).toMatchObject({ paused: true });
      expect(survivor.frozen()).toBe(true);
      expect(survivor.commands.length).toBe(commandsBefore);
    } finally {
      for (const frame of frames) {
        await frame.activity.setIdle(false).catch(() => undefined);
        frame.destroy();
      }
    }
  });

  it('reads each frame tree once per sharing event pass across the whole fleet', async () => {
    const frames = fleet(20);
    try {
      for (const frame of frames) expect(await frame.activity.setIdle(true)).toMatchObject({ paused: true });
      const before = frames.map((frame) => frame.reads());
      let passes = 0;
      const stop = watchRendererSharing(() => { passes += 1; }, frames[0]!.guests);
      try {
        await Bun.sleep(300);
        expect(passes).toBe(0);
        checkRendererSharing();
        checkRendererSharing();
        const reads = frames.reduce((total, frame, index) => total + frame.reads() - before[index]!, 0);
        expect(passes).toBe(2);
        expect(reads).toBe(frames.length * passes);
      } finally {
        stop();
      }
    } finally {
      for (const frame of frames) {
        await frame.activity.setIdle(false).catch(() => undefined);
        frame.destroy();
      }
    }
  });

  it('reads each frame tree once per sweep across the whole fleet', async () => {
    const frames = fleet(20);
    try {
      for (const frame of frames) expect(await frame.activity.setIdle(true)).toMatchObject({ paused: true });
      const before = frames.map((frame) => frame.reads());
      checkFrameProcessSharing();
      const reads = frames.reduce((total, frame, index) => total + frame.reads() - before[index]!, 0);
      expect(reads).toBe(frames.length);
    } finally {
      for (const frame of frames) {
        await frame.activity.setIdle(false).catch(() => undefined);
        frame.destroy();
      }
    }
  });

  it('reuses a survey it is handed, so the two sweeps of one event read the fleet once', async () => {
    const frames = fleet(4);
    try {
      for (const frame of frames) expect(await frame.activity.setIdle(true)).toMatchObject({ paused: true });
      const before = frames.map((frame) => frame.reads());
      const read = (): number => frames.reduce((total, frame, index) => total + frame.reads() - before[index]!, 0);
      const surveyOf = sharingSurveys();
      checkFrameProcessSharing(surveyOf);
      const once = read();
      checkFrameProcessSharing(surveyOf);
      expect(once).toBe(frames.length);
      expect(read()).toBe(once);
    } finally {
      for (const frame of frames) {
        await frame.activity.setIdle(false).catch(() => undefined);
        frame.destroy();
      }
    }
  });

  it('sweeps past a Frame whose frame record nobody can read', async () => {
    const frames = fleet(4);
    const leaving = frames[1]!;
    const staying = frames.filter((frame) => frame !== leaving);
    try {
      for (const frame of frames) expect(await frame.activity.setIdle(true)).toMatchObject({ paused: true });
      const commandsBefore = staying.map((frame) => frame.commands.length);

      leaving.disposeFrameRecord();
      expect(() => { checkFrameProcessSharing(); }).not.toThrow();
      await settle();

      for (const [index, frame] of staying.entries()) {
        expect(frame.activity.snapshot()).toMatchObject({ paused: true });
        expect(frame.commands.length).toBe(commandsBefore[index]!);
      }
    } finally {
      for (const frame of frames) {
        await frame.activity.setIdle(false).catch(() => undefined);
        frame.destroy();
      }
    }
  });

  const neverRetriesAFreezeEndedAt = async (command: string): Promise<void> => {
    const test = nativeRig(950);
    test.detachDuring(command);
    try {
      await test.activity.setIdle(true).catch(() => undefined);
      const settled = test.commands.length;
      const captures = test.captures();
      // Microtask turns rather than a timer: a chain that re-schedules itself starves every timer, so a
      // timer-based wait would hang here instead of failing. Microtasks still run in turn (ONL-3455).
      for (let drain = 0; drain < 200; drain += 1) await Promise.resolve();

      // The event that ended the freeze must not have started another one (ONL-3455).
      expect(test.commands.length).toBe(settled);
      await settle();
      expect(test.commands.length).toBe(settled);
      expect(test.captures()).toBe(captures);
      expect(test.activity.snapshot()).toEqual({ paused: false });
      expect(test.attached()).toBe(false);
    } finally {
      test.destroy();
    }
  };

  it('never retries a freeze the renderer ended at Debugger.enable', async () => {
    await neverRetriesAFreezeEndedAt('Debugger.enable');
  });

  it('never retries a freeze the renderer ended at Debugger.pause', async () => {
    await neverRetriesAFreezeEndedAt('Debugger.pause');
  });

  it('releases a crashed Frame whose debugger still reads attached', async () => {
    const test = nativeRig(933);
    try {
      await test.activity.setIdle(true);
      expect(test.attached()).toBe(true);
      test.detachThrows();
      test.disposeFrameTree();
      expect(() => { (test.guest as unknown as EventEmitter).emit('render-process-gone'); }).not.toThrow();
      await settle();

      expect(test.activity.snapshot()).toEqual({ paused: false });
      const refresh = spyOn(test.activity, 'refresh');
      try {
        await settle();
        expect(refresh).not.toHaveBeenCalled();
      } finally {
        refresh.mockRestore();
      }
    } finally {
      test.destroy();
    }
  });

  it('keeps a Frame reported paused while a live renderer holds on to its freeze', async () => {
    const test = nativeRig(934);
    try {
      expect(await test.activity.setIdle(true)).toMatchObject({ paused: true });
      test.wakeThrows();
      test.detachThrows();
      await expect(test.activity.setIdle(false)).rejects.toThrow('wake failed');

      // The renderer is still suspended, so awake is not what the Frame is (ONL-3455).
      expect(test.frozen()).toBe(true);
      expect(test.attached()).toBe(true);
      expect(test.activity.snapshot()).toMatchObject({ paused: true });
      const settled = test.commands.length;
      await settle();
      expect(test.commands.length).toBe(settled);

      // The freeze keeps its owner and its watch, so a renderer another guest joins still reaches this Frame.
      const joiner = nativeRig(934);
      test.registry.push(joiner.guest);
      invalidateRendererSharing();
      const refresh = spyOn(test.activity, 'refresh');
      try {
        checkFrameProcessSharing();
        expect(refresh).toHaveBeenCalledTimes(1);
      } finally {
        refresh.mockRestore();
        joiner.destroy();
      }
    } finally {
      test.destroy();
    }
  });

  it('releases a freeze a live renderer held on to as soon as its debugger lets go', async () => {
    const test = nativeRig(935);
    try {
      await test.activity.setIdle(true);
      test.wakeThrows();
      test.detachThrows();
      await expect(test.activity.setIdle(false)).rejects.toThrow('wake failed');
      expect(test.activity.snapshot()).toMatchObject({ paused: true });

      test.wakeThrows(false);
      test.detachThrows(false);
      expect(await test.activity.setIdle(false)).toEqual({ paused: false });
      expect(test.frozen()).toBe(false);
      expect(test.attached()).toBe(false);
    } finally {
      test.destroy();
    }
  });

  it('retries a release a live renderer refused while nothing reports the Frame paused', async () => {
    const test = nativeRig(936);
    const joiner = nativeRig(936);
    try {
      test.unconfirmed();
      test.wakeThrows();
      test.detachThrows();
      const pausing = test.activity.setIdle(true);
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      test.registry.push(joiner.guest);
      invalidateRendererSharing();
      test.debuggerPort.emit('message', {}, 'Debugger.paused', {});
      await expect(pausing).rejects.toThrow('Frame renderer is shared');

      // A pause that failed with the renderer suspended leaves a freeze no state reports, and a way out of it.
      expect(test.activity.snapshot()).toEqual({ paused: false });
      expect(test.attached()).toBe(true);
      test.wakeThrows(false);
      test.detachThrows(false);
      await test.activity.setIdle(false);
      expect(test.attached()).toBe(false);
      expect(test.commands.filter((command) => command === 'Debugger.disable')).toHaveLength(2);
    } finally {
      test.destroy();
      joiner.destroy();
    }
  });

  it('still wakes a Frame whose renderer another guest actually joins', async () => {
    const frames = fleet(3);
    const [joined, , leaving] = frames;
    try {
      for (const frame of frames) await frame.activity.setIdle(true);
      leaving!.disposeFrameTree();
      frames[1]!.frames.push({ osProcessId: 900, detached: false, frameTreeNodeId: nextFrameId++ });
      checkFrameProcessSharing();
      await settle();

      expect(joined!.activity.snapshot()).toEqual({ paused: false });
      expect(joined!.frozen()).toBe(false);
      expect(frames[1]!.activity.snapshot()).toMatchObject({ paused: true });
    } finally {
      for (const frame of frames) {
        await frame.activity.setIdle(false).catch(() => undefined);
        frame.destroy();
      }
    }
  });

  it('schedules one refresh for a sharing change, not one per check', async () => {
    const frames = fleet(2);
    const [paused, joiner] = frames;
    try {
      await paused!.activity.setIdle(true);
      const refresh = spyOn(paused!.activity, 'refresh');
      try {
        joiner!.frames.push({ osProcessId: 900, detached: false, frameTreeNodeId: nextFrameId++ });
        for (let check = 0; check < 12; check += 1) checkFrameProcessSharing();
        expect(refresh).toHaveBeenCalledTimes(1);
      } finally {
        refresh.mockRestore();
      }
    } finally {
      for (const frame of frames) {
        await frame.activity.setIdle(false).catch(() => undefined);
        frame.destroy();
      }
    }
  });

  it('stops watching sharing when the debugger is already gone before the wake', async () => {
    const test = nativeRig(931);
    try {
      for (let cycle = 0; cycle < 3; cycle += 1) {
        await test.activity.setIdle(true);
        test.loseDebugger();
        await test.activity.setIdle(false);
      }
      test.destroy();
      await Bun.sleep(50);
      const refresh = spyOn(test.activity, 'refresh');
      try {
        await settle();
        expect(refresh).not.toHaveBeenCalled();
      } finally {
        refresh.mockRestore();
      }
    } finally {
      test.destroy();
    }
  });

  it('stops watching sharing when the renderer process is gone', async () => {
    const test = nativeRig(932);
    try {
      await test.activity.setIdle(true);
      test.loseDebugger();
      (test.guest as unknown as EventEmitter).emit('render-process-gone');
      test.disposeFrameTree();
      await Bun.sleep(50);
      const refresh = spyOn(test.activity, 'refresh');
      try {
        await settle();
        expect(refresh).not.toHaveBeenCalled();
      } finally {
        refresh.mockRestore();
      }
    } finally {
      test.destroy();
    }
  });
});

function rig() {
  const transitions: boolean[] = [];
  let loading = false;
  let destroyed = false;
  let snapshots = 0;
  const activity = createFrameActivity({
    isDestroyed: () => destroyed,
    isLoading: () => loading,
    isBusy: () => false,
    isFrozen: () => false,
    settle: async () => {},
    thumbnail: async () => { snapshots += 1; return 'data:image/png;base64,thumb'; },
    transition: async (paused) => { transitions.push(paused); },
  });
  return { activity, transitions, snapshots: () => snapshots, loading: () => { loading = true; }, loaded: () => { loading = false; }, destroy: () => { destroyed = true; } };
}

describe('Frame activity', () => {
  for (const stage of ['capturing', 'pausing', 'waking']) {
    it(`does not restore a lost freeze when stale ${stage} work completes`, async () => {
      let finish: () => void = () => {};
      const work = new Promise<void>((resolve) => { finish = resolve; });
      let held = false;
      const transitions: boolean[] = [];
      const activity = createFrameActivity({
        isDestroyed: () => false,
        isLoading: () => false,
        isBusy: () => false,
        isFrozen: () => false,
        settle: async () => {},
        thumbnail: async () => {
          if (held && stage === 'capturing') await work;
          return 'thumbnail';
        },
        transition: async (paused) => {
          transitions.push(paused);
          if (held && stage === (paused ? 'pausing' : 'waking')) await work;
        },
      });
      if (stage === 'waking') await activity.setIdle(true);
      held = true;
      const changing = activity.setIdle(stage !== 'waking', false, true, 0);
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      activity.freezeLost();
      const before = [...transitions];
      finish();
      expect(await changing).toEqual({ paused: false });
      expect(activity.snapshot(0)).toEqual({ paused: false });
      await Bun.sleep(0);
      expect(transitions).toEqual(before);
      const revision = stage === 'waking' ? 2 : 1;
      expect(await activity.setIdle(true, false, true, 0)).toEqual({ paused: true, pictureRevision: revision, thumbnail: 'thumbnail' });
      expect(activity.snapshot(revision)).toEqual({ paused: true, pictureRevision: revision });
      await activity.setIdle(false);
    });
  }

  it('keeps an unchanged paused Frame suspended across repeated camera gestures', async () => {
    const test = rig();
    await test.activity.setIdle(true);
    for (let gesture = 0; gesture < 3; gesture += 1) {
      await test.activity.setIdle(true, true);
      await test.activity.setIdle(true, false);
    }
    expect(test.snapshots()).toBe(1);
    expect(test.transitions).toEqual([true]);
  });

  it('holds a pause confirmed during a gesture until settle instead of immediately thawing', async () => {
    let finish: () => void = () => {};
    const transitions: boolean[] = [];
    const activity = createFrameActivity({
      isDestroyed: () => false,
      isLoading: () => false,
      isBusy: () => false,
      isFrozen: () => false,
      settle: async () => {},
      thumbnail: async () => 'thumbnail',
      transition: async (paused) => {
        transitions.push(paused);
        if (paused) await new Promise<void>((resolve) => { finish = resolve; });
      },
    });
    const pausing = activity.setIdle(true);
    await Promise.resolve();
    await Promise.resolve();
    const moving = activity.setIdle(false, true);
    finish();
    await Promise.all([pausing, moving]);
    expect(transitions).toEqual([true]);
    await activity.setIdle(false, false);
    expect(transitions).toEqual([true, false]);
  });

  it('does not hold a pictureless pause through a camera gesture', async () => {
    const transitions: boolean[] = [];
    const activity = createFrameActivity({
      isDestroyed: () => false,
      isLoading: () => false,
      isBusy: () => false,
      isFrozen: () => false,
      settle: async () => {},
      thumbnail: async () => undefined,
      transition: async (paused) => { transitions.push(paused); },
    });
    expect(await activity.setIdle(true, false, false)).toEqual({ paused: true });
    expect(await activity.setIdle(false, true)).toEqual({ paused: false });
    expect(transitions).toEqual([true, false]);
  });

  it('never swaps live or paused Frames during a camera gesture', async () => {
    const test = rig();
    await test.activity.setIdle(true, true);
    expect(test.transitions).toEqual([]);
    await test.activity.setIdle(true, false);
    expect(test.transitions).toEqual([true]);
    await test.activity.setIdle(false, true);
    expect(test.transitions).toEqual([true]);
    await test.activity.setIdle(false, false);
    expect(test.transitions).toEqual([true, false]);
  });

  it('cancels a pending thumbnail pause when a gesture starts', async () => {
    let finish: (value: string) => void = () => {};
    const transitions: boolean[] = [];
    const activity = createFrameActivity({
      isDestroyed: () => false,
      isLoading: () => false,
      isBusy: () => false,
      isFrozen: () => false,
      settle: async () => {},
      thumbnail: () => new Promise<string>((resolve) => { finish = resolve; }),
      transition: async (paused) => { transitions.push(paused); },
    });
    const pausing = activity.setIdle(true);
    await Promise.resolve();
    const moving = activity.setIdle(true, true);
    finish('thumbnail');
    await Promise.all([pausing, moving]);
    expect(transitions).toEqual([]);
  });

  it('keeps a thumbnail and freezes once, then resumes the same guest', async () => {
    const test = rig();
    expect(await test.activity.setIdle(true)).toEqual({ paused: true, thumbnail: 'data:image/png;base64,thumb' });
    await test.activity.setIdle(true);
    expect(test.snapshots()).toBe(1);
    expect(await test.activity.setIdle(false)).toEqual({ paused: false });
    expect(test.transitions).toEqual([true, false]);
  });

  it('leaves pending navigation and destroyed guests alone', async () => {
    const test = rig();
    test.loading();
    expect(await test.activity.setIdle(true)).toEqual({ paused: false });
    test.destroy();
    await test.activity.setIdle(true);
    expect(test.transitions).toEqual([]);
    expect(test.snapshots()).toBe(0);
  });

  it('wakes for loading without forgetting the offscreen policy, then pauses when navigation settles', async () => {
    const test = rig();
    await test.activity.setIdle(true);
    test.loading();
    await test.activity.refresh();
    expect(test.activity.snapshot()).toEqual({ paused: false });
    test.loaded();
    await test.activity.refresh();
    expect(test.activity.snapshot()).toMatchObject({ paused: true });
    expect(test.transitions).toEqual([true, false, true]);
  });

  it('wakes before capture and cannot freeze while it is busy', async () => {
    const test = rig();
    await test.activity.setIdle(true);
    await test.activity.withAwake(async () => {
      expect(test.transitions).toEqual([true, false]);
      expect(await test.activity.setIdle(true)).toEqual({ paused: false });
      await test.activity.withAwake(async () => {
        expect(test.transitions).toEqual([true, false]);
      });
    });
    await test.activity.setIdle(true);
    expect(test.transitions).toEqual([true, false, true]);
  });

  it('releases a failed operation and permits later pause', async () => {
    const test = rig();
    await expect(test.activity.withAwake(async () => { throw new Error('capture failed'); })).rejects.toThrow('capture failed');
    expect(await test.activity.setIdle(true)).toMatchObject({ paused: true });
  });

  it('does not freeze if the Frame returns during thumbnail capture', async () => {
    let finish: (value: string) => void = () => {};
    const transitions: boolean[] = [];
    const activity = createFrameActivity({
      isDestroyed: () => false,
      isLoading: () => false,
      isBusy: () => false,
      isFrozen: () => false,
      settle: async () => {},
      thumbnail: () => new Promise<string>((resolve) => { finish = resolve; }),
      transition: async (paused) => { transitions.push(paused); },
    });
    const pausing = activity.setIdle(true);
    await Promise.resolve();
    const waking = activity.setIdle(false);
    finish('thumbnail');
    await Promise.all([pausing, waking]);
    expect(transitions).toEqual([]);
  });

  it('discards an old thumbnail when navigation starts and settles during capture', async () => {
    let finish: (value: string) => void = () => {};
    let loading = false;
    let captures = 0;
    const transitions: boolean[] = [];
    const activity = createFrameActivity({
      isDestroyed: () => false,
      isLoading: () => loading,
      isBusy: () => false,
      isFrozen: () => false,
      settle: async () => {},
      thumbnail: async () => {
        captures += 1;
        if (captures === 1) return new Promise<string>((resolve) => { finish = resolve; });
        return 'new document';
      },
      transition: async (paused) => { transitions.push(paused); },
    });
    const pausing = activity.setIdle(true);
    await Promise.resolve();
    loading = true;
    const navigating = activity.refresh();
    loading = false;
    const settled = activity.refresh();
    finish('old document');
    await Promise.all([pausing, navigating, settled]);
    expect(captures).toBe(2);
    expect(activity.snapshot()).toEqual({ paused: true, thumbnail: 'new document' });
    expect(transitions).toEqual([true]);
  });

  it('does not strand a guest if it returns during the freeze command', async () => {
    let finish: () => void = () => {};
    const transitions: boolean[] = [];
    const activity = createFrameActivity({
      isDestroyed: () => false,
      isLoading: () => false,
      isBusy: () => false,
      isFrozen: () => false,
      settle: async () => {},
      thumbnail: async () => 'thumbnail',
      transition: async (paused) => {
        transitions.push(paused);
        if (paused) await new Promise<void>((resolve) => { finish = resolve; });
      },
    });
    const pausing = activity.setIdle(true);
    await Promise.resolve();
    await Promise.resolve();
    const waking = activity.setIdle(false);
    finish();
    await Promise.all([pausing, waking]);
    expect(transitions).toEqual([true, false]);
  });

  it('recovers after a rejected thumbnail without wedging the queue', async () => {
    let fails = true;
    const activity = createFrameActivity({
      isDestroyed: () => false,
      isLoading: () => false,
      isBusy: () => false,
      isFrozen: () => false,
      settle: async () => {},
      thumbnail: async () => { if (fails) throw new Error('capture unavailable'); return 'thumbnail'; },
      transition: async () => {},
    });
    await expect(activity.setIdle(true)).rejects.toThrow('capture unavailable');
    fails = false;
    expect(await activity.setIdle(true)).toMatchObject({ paused: true });
  });

  it('retains an accurate thumbnail when thaw fails and retries without replacing the guest', async () => {
    let failResume = true;
    const activity = createFrameActivity({
      isDestroyed: () => false,
      isLoading: () => false,
      isBusy: () => false,
      isFrozen: () => false,
      settle: async () => {},
      thumbnail: async () => 'thumbnail',
      transition: async (paused) => { if (!paused && failResume) throw new Error('debugger busy'); },
    });
    await activity.setIdle(true);
    await expect(activity.setIdle(false)).rejects.toThrow('debugger busy');
    expect(activity.snapshot()).toEqual({ paused: true, thumbnail: 'thumbnail' });
    failResume = false;
    expect(await activity.setIdle(false)).toEqual({ paused: false });
    expect(await activity.setIdle(true)).toEqual({ paused: true, thumbnail: 'thumbnail' });
  });

  it('does not read loading state if the guest is destroyed during a transition', async () => {
    let destroyed = false;
    const activity = createFrameActivity({
      isDestroyed: () => destroyed,
      isLoading: () => { if (destroyed) throw new Error('guest destroyed'); return false; },
      isBusy: () => false,
      isFrozen: () => false,
      settle: async () => {},
      thumbnail: async () => 'thumbnail',
      transition: async () => { destroyed = true; },
    });
    expect(await activity.setIdle(true)).toEqual({ paused: false });
  });
});

async function turnsUntil(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 200 && !done(); turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
  expect(done()).toBe(true);
}

function settlingRig() {
  const steps: string[] = [];
  let picture = 0;
  let finish: () => void = () => {};
  let holdSettle = false;
  const activity = createFrameActivity({
    isDestroyed: () => false,
    isLoading: () => false,
    isBusy: () => false,
    isFrozen: () => false,
    thumbnail: async () => { picture += 1; steps.push(`picture ${String(picture)}`); return `picture ${String(picture)}`; },
    transition: async (paused) => { steps.push(paused ? 'pause' : 'wake'); },
    settle: async (reloadSent) => {
      steps.push(reloadSent ? 'settle reload' : 'settle');
      if (holdSettle) await new Promise<void>((resolve) => { finish = resolve; });
      steps.push('settled');
    },
  });
  return {
    activity,
    steps,
    hold: () => { holdSettle = true; },
    finish: () => { holdSettle = false; finish(); },
  };
}

describe('a page that changed while its Frame was paused', () => {
  it('wakes the Frame, keeps it awake until the page has settled, then pauses it again under a new picture', async () => {
    const test = settlingRig();
    expect(await test.activity.setIdle(true)).toMatchObject({ paused: true, thumbnail: 'picture 1' });
    test.hold();
    const changing = test.activity.changed();
    await turnsUntil(() => test.steps.includes('settle reload'));
    expect(test.activity.snapshot()).toEqual({ paused: false });
    expect(await test.activity.setIdle(true)).toEqual({ paused: false });
    test.finish();
    await changing;
    await Bun.sleep(0);
    expect(test.activity.snapshot()).toMatchObject({ paused: true, thumbnail: 'picture 2' });
    expect(test.steps).toEqual(['picture 1', 'pause', 'wake', 'settle reload', 'settled', 'picture 2', 'pause']);
  });

  it('settles a Frame whose pause lands just after the change', async () => {
    const test = settlingRig();
    const pausing = test.activity.setIdle(true);
    const changing = test.activity.changed();
    await Promise.all([pausing, changing]);
    await Bun.sleep(0);
    expect(test.steps).toEqual(['picture 1', 'pause', 'wake', 'settle reload', 'settled', 'picture 2', 'pause']);
  });

  it('leaves a paused Frame off screen paused, and lets its page settle when it is next read', async () => {
    const test = settlingRig();
    await test.activity.setIdle(true, false, false);
    await test.activity.changed();
    expect(test.steps).toEqual(['pause']);
    await test.activity.withAwake(async () => { test.steps.push('read'); });
    expect(test.steps.slice(0, 5)).toEqual(['pause', 'wake', 'settle reload', 'settled', 'read']);
  });

  it('lets the page of a paused Frame off screen settle when it comes back on screen', async () => {
    const test = settlingRig();
    await test.activity.setIdle(true, false, false);
    await test.activity.changed();
    await test.activity.setIdle(true, false, true);
    await Bun.sleep(0);
    expect(test.steps).toEqual(['pause', 'wake', 'settle reload', 'settled', 'picture 1', 'pause']);
  });

  it('leaves an awake Frame alone, since its page acts on the change itself', async () => {
    const test = settlingRig();
    await test.activity.changed();
    expect(test.steps).toEqual([]);
  });

  it('runs a read made while the page settles only once it has settled', async () => {
    const test = settlingRig();
    await test.activity.setIdle(true);
    test.hold();
    const changing = test.activity.changed();
    await turnsUntil(() => test.steps.includes('settle reload'));
    const reading = test.activity.withAwake(async () => { test.steps.push('read'); });
    await Bun.sleep(0);
    expect(test.steps).not.toContain('read');
    test.finish();
    await Promise.all([changing, reading]);
    expect(test.steps.indexOf('read')).toBeGreaterThan(test.steps.indexOf('settled'));
  });

  it('lets a page a read woke settle before reading it, and reads an awake page at once', async () => {
    const test = settlingRig();
    await test.activity.withAwake(async () => { test.steps.push('read'); });
    expect(test.steps).toEqual(['read']);
    await test.activity.setIdle(true);
    test.steps.length = 0;
    await test.activity.withAwake(async () => { test.steps.push('read'); });
    expect(test.steps.slice(0, 4)).toEqual(['wake', 'settle', 'settled', 'read']);
  });
});

describe('a starter that reloaded its pages', () => {
  it('wakes the paused Frames on screen showing its port, and pauses them again', async () => {
    const shared: WebContents[] = [];
    const served = nativeRig(4101, undefined, shared);
    const other = nativeRig(4102, undefined, shared);
    Object.defineProperty(other.guest, 'getURL', { value: () => 'http://localhost:3001/' });
    try {
      await served.activity.setIdle(true);
      await other.activity.setIdle(true);
      expect([served.frozen(), other.frozen()]).toEqual([true, true]);
      const waking = wakeFramesServedOn(3000, () => shared);
      const page = served.guest as unknown as EventEmitter;
      await turnsUntil(() => page.listenerCount('did-start-loading') > 1);
      page.emit('did-start-loading');
      await waking;
      expect(served.commands.filter((command) => command === 'Debugger.disable')).toHaveLength(1);
      expect(served.frozen()).toBe(true);
      expect(other.commands).not.toContain('Debugger.disable');
    } finally {
      served.destroy();
      other.destroy();
    }
  });

  it('leaves a paused Frame off screen paused, and lets its page settle on the next read', async () => {
    const shared: WebContents[] = [];
    const off = nativeRig(4103, undefined, shared);
    try {
      await off.activity.setIdle(true, false, false);
      await wakeFramesServedOn(3000, () => shared);
      expect(off.frozen()).toBe(true);
      expect(off.commands).not.toContain('Debugger.disable');
      const page = off.guest as unknown as EventEmitter;
      const reading = withFrameAwake(off.guest, async () => off.commands.includes('Debugger.disable') && page.listenerCount('did-start-loading') === 1);
      await turnsUntil(() => page.listenerCount('did-start-loading') > 1);
      page.emit('did-start-loading');
      expect(await reading).toBe(true);
    } finally {
      off.destroy();
    }
  });

  it('gives up on a page that never runs its queue or starts its reload, and pauses it again', async () => {
    const shared: WebContents[] = [];
    const stuck = nativeRig(4104, undefined, shared);
    const painted = stuck.guest.executeJavaScriptInIsolatedWorld.bind(stuck.guest);
    Object.defineProperty(stuck.guest, 'executeJavaScriptInIsolatedWorld', {
      value: (world: number, scripts: { code: string }[]) =>
        scripts[0]?.code.includes('setTimeout') ? new Promise(() => {}) : painted(world, scripts),
    });
    try {
      await stuck.activity.setIdle(true);
      jest.useFakeTimers();
      const elapsed = await fakeElapsed(wakeFramesServedOn(3000, () => shared), { advance: (ms) => jest.advanceTimersByTime(ms), limitMs: 3_000 });
      expect(elapsed).toBeGreaterThanOrEqual(1_500);
      expect(elapsed).toBeLessThan(1_600);
      jest.useRealTimers();
      await turnsUntil(() => stuck.frozen());
    } finally {
      jest.useRealTimers();
      stuck.destroy();
    }
  });
});
