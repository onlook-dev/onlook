import { describe, expect, it } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { session } from 'electron';
import { ARTIFACTS_PARTITION } from '@studio/events';
import { framesSession } from '../frames/partition.js';
import { views } from '../tabs/views.js';
import {
  captureGuest,
  captureGuestForThumbnail,
  clipGuest,
  evaluateInGuest,
  readGuestFrame,
  readGuestPageError,
  THUMBNAIL_SOURCE_MAX_EDGE,
  type GuestSource,
} from './cdp.js';
import { seatTabFreezer, type RevealFacts } from './capture-view.js';
import { NOT_DRAWING_PREFIX, seatTabDrawing } from './not-drawing.js';

interface FakeImage {
  isEmpty(): boolean;
  toPNG(): Buffer;
  getSize(): { width: number; height: number };
  toBitmap(): Buffer;
  resize(options: { width?: number; height?: number; quality?: string }): FakeImage;
  crop(rect: { x: number; y: number; width: number; height: number }): FakeImage;
  resizes: { width: number; height: number }[];
  pngReads: number;
}

const fakeImage = (base64: string, empty = false, size = { width: 800, height: 600 }): FakeImage => {
  const image: FakeImage = {
    isEmpty: () => empty,
    toPNG: () => {
      image.pngReads += 1;
      return Buffer.from(base64, 'base64');
    },
    getSize: () => size,
    toBitmap: () => Buffer.alloc(0),
    resize: (options) => {
      const asked = { width: options.width ?? size.width, height: options.height ?? size.height };
      image.resizes.push(asked);
      return fakeImage(base64, empty, asked);
    },
    crop: (rect) => fakeImage(base64, empty, { width: rect.width, height: rect.height }),
    resizes: [],
    pngReads: 0,
  };
  return image;
};

interface FakeGuest {
  id: number;
  hostWebContents?: unknown;
  attached: boolean;
  attachCount: number;
  detachCount: number;
  destroyed: boolean;
  isDestroyed(): boolean;
  getType(): string;
  getURL(): string;
  getZoomFactor(): number;
  session: unknown;
  capturePage(rect?: { x: number; y: number; width: number; height: number }): Promise<FakeImage>;
  captureRects: ({ x: number; y: number; width: number; height: number } | undefined)[];
  isolatedReads: number;
  executeJavaScriptInIsolatedWorld(worldId: number, scripts: { code: string }[]): Promise<unknown>;
  loading: boolean;
  isLoading(): boolean;
  stopLoading(): void;
  on(event: string, listener: () => void): void;
  removeListener(event: string, listener: () => void): void;
  debugger: {
    isAttached(): boolean;
    attach(version?: string): void;
    detach(): void;
    sendCommand(method: string, params?: object): Promise<unknown>;
  };
}

interface FakeOptions {
  destroyed?: boolean;
  attachThrows?: string;
  alreadyAttached?: boolean;
  respond?: (method: string, params?: object) => Promise<unknown>;
  capture?: () => Promise<FakeImage>;
  type?: string;
  url?: string;
  session?: unknown;
  isolated?: () => Promise<unknown>;
  isolatedThrows?: string;
  viewport?: { width: number; height: number; ratio?: number };
  zoom?: number;
}

function fakeGuest(options: FakeOptions = {}): FakeGuest {
  const listeners = new Map<string, (() => void)[]>();
  const guest: FakeGuest = {
    id: 1,
    attached: options.alreadyAttached ?? false,
    attachCount: 0,
    detachCount: 0,
    destroyed: options.destroyed ?? false,
    isDestroyed: () => guest.destroyed,
    getType: () => options.type ?? 'webview',
    getURL: () => options.url ?? 'http://localhost:3000/',
    getZoomFactor: () => options.zoom ?? 1,
    session: options.session ?? framesSession(),
    captureRects: [],
    capturePage: (rect) => {
      guest.captureRects.push(rect);
      return options.capture ? options.capture() : Promise.resolve(fakeImage('iVBORw0KGgo='));
    },
    loading: false,
    isLoading: () => guest.loading,
    stopLoading: () => {
      guest.loading = false;
      for (const listener of [...(listeners.get('did-stop-loading') ?? [])]) listener();
    },
    on: (event, listener) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
    removeListener: (event, listener) => {
      listeners.set(event, (listeners.get(event) ?? []).filter((each) => each !== listener));
    },
    isolatedReads: 0,
    executeJavaScriptInIsolatedWorld: (_worldId, scripts) => {
      guest.isolatedReads += 1;
      if (options.isolatedThrows !== undefined) throw new Error(options.isolatedThrows);
      return options.isolated ? options.isolated() : Promise.resolve(scripts[0]?.code.includes('innerWidth') ? { ratio: 1, ...(options.viewport ?? { width: 800, height: 600 }) } : {});
    },
    debugger: {
      isAttached: () => guest.attached,
      attach: () => {
        if (options.attachThrows !== undefined) throw new Error(options.attachThrows);
        guest.attachCount += 1;
        guest.attached = true;
      },
      detach: () => {
        guest.detachCount += 1;
        guest.attached = false;
      },
      sendCommand: async (method, params) => {
        if (options.respond) return options.respond(method, params);
        return {};
      },
    },
  };
  return guest;
}

const sourceFor = (guest: FakeGuest | undefined): GuestSource =>
  (() => guest) as unknown as GuestSource;

const passDeadline = <Value>(work: Promise<Value>): Promise<Value> => work;

it('restores live scroll after capturing a setup script, including a failed capture', async () => {
  for (const fails of [false, true]) {
    const steps: string[] = [];
    let captures = 0;
    const guest = fakeGuest({
      respond: async (method) => {
        if (method === 'Runtime.evaluate') steps.push('setup');
        return { result: { value: 'ready' } };
      },
      capture: async () => {
        captures += 1;
        steps.push('capture');
        if (fails && captures === 1) throw new Error('capture failed');
        return fakeImage('QUJD');
      },
    });
    const isolated = guest.executeJavaScriptInIsolatedWorld;
    guest.executeJavaScriptInIsolatedWorld = async (world, scripts) => {
      if (scripts[0]?.code.includes('onlookCaptureScroll')) {
        steps.push(scripts[0].code.includes('delete') ? 'restore' : 'save');
        return true;
      }
      return isolated(world, scripts);
    };
    const result = await captureGuest({ ...deps(guest, 1), setupScript: 'scrollTo(0, 900)', withDeadline: passDeadline });
    expect(result.ok).toBe(!fails);
    if (!fails) expect(result).toMatchObject({ pngBase64: 'QUJD' });
    expect(steps).toEqual(['save', 'setup', 'capture', 'restore']);
    expect(guest.attached).toBe(false);
    expect(guest.detachCount).toBe(1);
    expect((await evaluateInGuest({ ...deps(guest, 1), withDeadline: passDeadline }, '1 + 1')).ok).toBe(true);
    expect((await captureGuest({ ...deps(guest, 1), withDeadline: passDeadline })).ok).toBe(true);
  }
});

it('restores after setup failure or cancellation without taking a picture', async () => {
  for (const cancelled of [false, true]) {
    const turn = new AbortController();
    const steps: string[] = [];
    let evaluations = 0;
    const guest = fakeGuest({ respond: async (method) => {
      if (method !== 'Runtime.evaluate') return {};
      evaluations += 1;
      if (evaluations !== 1) return { result: { value: 'ready' } };
      if (cancelled) turn.abort();
      return cancelled ? { result: { value: 'ready' } } : { exceptionDetails: { text: 'setup failed' } };
    } });
    const isolated = guest.executeJavaScriptInIsolatedWorld;
    guest.executeJavaScriptInIsolatedWorld = async (world, scripts) => {
      if (!scripts[0]?.code.includes('onlookCaptureScroll')) return isolated(world, scripts);
      steps.push(scripts[0]?.code.includes('delete') ? 'restore' : 'save');
      return true;
    };
    const result = await captureGuest({ ...deps(guest, 1), setupScript: 'scrollTo(0, 900)', signal: turn.signal, withDeadline: passDeadline });
    expect(result.ok).toBe(false);
    expect(guest.captureRects).toEqual([]);
    expect(steps).toEqual(['save', 'restore']);
    expect(guest.attached).toBe(false);
    expect(guest.detachCount).toBe(1);
    expect((await evaluateInGuest({ ...deps(guest, 1), withDeadline: passDeadline }, '1 + 1')).ok).toBe(true);
    expect((await captureGuest({ ...deps(guest, 1), withDeadline: passDeadline })).ok).toBe(true);
  }
});

it.each([false, true])('queues overlapping setup captures first-in first-out and returns both screenshots (hosted: %s)', async (hosted) => {
  const pending = Promise.withResolvers<unknown>();
  const started = Promise.withResolvers<void>();
  const steps: string[] = [];
  let setups = 0;
  let captures = 0;
  const guest = fakeGuest({
    respond: async (method) => {
      if (method !== 'Runtime.evaluate') return {};
      setups += 1;
      steps.push(`setup ${setups}`);
      if (setups === 1) {
        started.resolve();
        return pending.promise;
      }
      return { result: { value: 'ready' } };
    },
    capture: async () => {
      captures += 1;
      steps.push(`capture ${captures}`);
      return fakeImage(captures === 1 ? 'QUJD' : 'REVG');
    },
  });
  const isolated = guest.executeJavaScriptInIsolatedWorld;
  guest.executeJavaScriptInIsolatedWorld = async (world, scripts) => {
    if (!scripts[0]?.code.includes('onlookCaptureScroll')) return isolated(world, scripts);
    steps.push(scripts[0].code.includes('delete') ? 'restore' : 'save');
    return true;
  };
  const unseat = hosted ? hostedBy(guest, []) : () => {};
  try {
    const first = captureGuest({ ...deps(guest, 1), setupScript: 'scrollTo(0, 900)', withDeadline: passDeadline });
    await started.promise;
    const second = captureGuest({ ...deps(guest, 1), setupScript: 'scrollTo(0, 100)', withDeadline: passDeadline });
    pending.resolve({ result: { value: 'ready' } });
    const results = await Promise.all([first, second]);
    expect(results[0]).toMatchObject({ ok: true, pngBase64: 'QUJD' });
    expect(results[1]).toMatchObject({ ok: true, pngBase64: 'REVG' });
    expect(steps).toEqual(['save', 'setup 1', 'capture 1', 'restore', 'save', 'setup 2', 'capture 2', 'restore']);
    expect(guest.attached).toBe(false);
    expect(guest.attachCount).toBe(2);
    expect(guest.detachCount).toBe(2);
  } finally {
    unseat();
  }
});

it('does not start setup on a cancelled turn or when saving scroll failed', async () => {
  for (const cancelled of [false, true]) {
    const turn = new AbortController();
    if (cancelled) turn.abort();
    const guest = fakeGuest({ isolatedThrows: 'page gone' });
    const result = await captureGuest({ ...deps(guest, 1), setupScript: 'scrollTo(0, 900)', signal: turn.signal, withDeadline: passDeadline });
    expect(result.ok).toBe(false);
    expect(guest.attachCount).toBe(0);
    expect(guest.captureRects).toEqual([]);
  }
});

it('refuses a snapshot without confirmation that scroll was saved', async () => {
  const guest = fakeGuest();
  const isolated = guest.executeJavaScriptInIsolatedWorld;
  guest.executeJavaScriptInIsolatedWorld = async (world, scripts) =>
    scripts[0]?.code.includes('onlookCaptureScroll') ? undefined : isolated(world, scripts);
  expect(await captureGuest({ ...deps(guest, 1), setupScript: 'scrollTo(0, 900)', withDeadline: passDeadline })).toMatchObject({
    ok: false, reason: 'the frame could not save its scroll position',
  });
  expect(guest.attachCount).toBe(0);
  expect(guest.captureRects).toEqual([]);
  expect((await captureGuest({ ...deps(guest, 1), withDeadline: passDeadline })).ok).toBe(true);
});

it('returns a good screenshot even when restoring scroll fails', async () => {
  const steps: string[] = [];
  const guest = fakeGuest({ capture: async () => {
    steps.push('capture');
    return fakeImage('QUJD');
  } });
  const isolated = guest.executeJavaScriptInIsolatedWorld;
  guest.executeJavaScriptInIsolatedWorld = async (world, scripts) => {
    if (!scripts[0]?.code.includes('onlookCaptureScroll')) return isolated(world, scripts);
    if (scripts[0].code.includes('delete')) {
      steps.push('restore');
      throw new Error('restoration failed');
    }
    steps.push('save');
    return true;
  };
  expect(await captureGuest({ ...deps(guest, 1), setupScript: 'scrollTo(0, 900)', withDeadline: passDeadline })).toMatchObject({
    ok: true, pngBase64: 'QUJD',
  });
  expect(steps).toEqual(['save', 'capture', 'restore']);
  expect(guest.attached).toBe(false);
  expect((await evaluateInGuest({ ...deps(guest, 1), withDeadline: passDeadline }, '1 + 1')).ok).toBe(true);
  expect((await captureGuest({ ...deps(guest, 1), withDeadline: passDeadline })).ok).toBe(true);
});

it('keeps setup exception contents out of the capture failure reason', async () => {
  const detail = 'synthetic page-only exception';
  const guest = fakeGuest({ respond: async () => ({ exceptionDetails: { text: detail } }) });
  guest.executeJavaScriptInIsolatedWorld = async () => true;
  const result = await captureGuest({ ...deps(guest, 1), setupScript: 'throw new Error()', withDeadline: passDeadline });
  expect(result).toMatchObject({ ok: false, reason: 'the setup script could not run', setup: { ok: false, reason: `the script threw in the page: ${detail}` } });
});

it('restores after the setup deadline and immediately allows evaluate and capture without waiting for late setup', async () => {
  const evaluation = Promise.withResolvers<unknown>();
  const deadlines: number[] = [];
  const steps: string[] = [];
  const timeoutReason = 'the page did not respond in time — it may be stuck in a loop or blocked by a dialog';
  let evaluations = 0;
  let top = 140;
  let saved = 0;
  const guest = fakeGuest({ respond: async (method) => {
    if (method !== 'Runtime.evaluate') return {};
    evaluations += 1;
    if (evaluations !== 1) return { result: { value: 2 } };
    steps.push('setup');
    top = 800;
    return evaluation.promise;
  } });
  const isolated = guest.executeJavaScriptInIsolatedWorld;
  guest.executeJavaScriptInIsolatedWorld = async (world, scripts) => {
    if (!scripts[0]?.code.includes('onlookCaptureScroll')) return isolated(world, scripts);
    if (scripts[0].code.includes('delete')) {
      steps.push('restore');
      top = saved;
    } else {
      steps.push('save');
      saved = top;
    }
    return true;
  };
  const withDeadline = <Value>(work: Promise<Value>, ms: number, reason?: string): Promise<Value> => {
    deadlines.push(ms);
    return deadlines.length === 2 ? Promise.reject(new Error(reason ?? timeoutReason)) : work;
  };
  const result = await captureGuest({ ...deps(guest, 1), setupScript: 'delayedScroll()', withDeadline });
  expect(result).toMatchObject({
    ok: false,
    reason: 'the setup script could not run',
    setup: { ok: false, reason: timeoutReason },
  });
  expect(deadlines).toEqual([20_000, 20_000, 20_000]);
  expect(steps).toEqual(['save', 'setup', 'restore']);
  expect(top).toBe(140);
  expect(guest.captureRects).toEqual([]);
  expect(guest.attached).toBe(false);
  expect(guest.attachCount).toBe(1);
  expect(guest.detachCount).toBe(1);
  expect(await evaluateInGuest({ ...deps(guest, 1), withDeadline: passDeadline }, '1 + 1')).toEqual({ ok: true, value: '2' });
  expect(await captureGuest({ ...deps(guest, 1), withDeadline: passDeadline })).toEqual({ ok: true, pngBase64: 'iVBORw0KGgo=' });
  expect(guest.attached).toBe(false);
  expect(guest.detachCount).toBe(2);
});

it('answers a save deadline without starting setup and immediately allows the next command', async () => {
  const saving = Promise.withResolvers<unknown>();
  const deadlines: number[] = [];
  const guest = fakeGuest();
  const isolated = guest.executeJavaScriptInIsolatedWorld;
  guest.executeJavaScriptInIsolatedWorld = async (world, scripts) => {
    if (!scripts[0]?.code.includes('onlookCaptureScroll')) return isolated(world, scripts);
    return scripts[0].code.includes('delete') ? true : saving.promise;
  };
  const withDeadline = <Value>(work: Promise<Value>, ms: number): Promise<Value> => {
    deadlines.push(ms);
    return deadlines.length === 1 ? Promise.reject(new Error('saving scroll timed out')) : work;
  };
  expect((await captureGuest({ ...deps(guest, 1), setupScript: 'scrollTo(0, 900)', withDeadline })).ok).toBe(false);
  expect(deadlines[0]).toBe(20_000);
  expect(guest.attachCount).toBe(0);
  expect(guest.captureRects).toEqual([]);
  expect((await evaluateInGuest({ ...deps(guest, 1), withDeadline: passDeadline }, '1 + 1')).ok).toBe(true);
  expect((await captureGuest({ ...deps(guest, 1), withDeadline: passDeadline })).ok).toBe(true);
});

it('returns a good screenshot at the restore deadline without waiting for late restoration', async () => {
  const restoring = Promise.withResolvers<unknown>();
  const deadlines: number[] = [];
  const steps: string[] = [];
  let restoreStarted = false;
  const guest = fakeGuest({ capture: async () => {
    steps.push('capture');
    return fakeImage('QUJD');
  } });
  const isolated = guest.executeJavaScriptInIsolatedWorld;
  guest.executeJavaScriptInIsolatedWorld = async (world, scripts) => {
    if (!scripts[0]?.code.includes('onlookCaptureScroll')) return isolated(world, scripts);
    if (scripts[0].code.includes('delete')) {
      steps.push('restore');
      restoreStarted = true;
      return restoring.promise;
    }
    steps.push('save');
    return true;
  };
  const withDeadline = <Value>(work: Promise<Value>, ms: number): Promise<Value> => {
    deadlines.push(ms);
    return restoreStarted ? Promise.reject(new Error('restoring scroll timed out')) : work;
  };
  expect(await captureGuest({ ...deps(guest, 1), setupScript: 'scrollTo(0, 900)', withDeadline })).toMatchObject({
    ok: true, pngBase64: 'QUJD',
  });
  expect(deadlines.at(-1)).toBe(20_000);
  expect(steps).toEqual(['save', 'capture', 'restore']);
  expect(guest.attached).toBe(false);
  expect((await evaluateInGuest({ ...deps(guest, 1), withDeadline: passDeadline }, '1 + 1')).ok).toBe(true);
  expect((await captureGuest({ ...deps(guest, 1), withDeadline: passDeadline })).ok).toBe(true);
});

it('reports a capture deadline as a capture failure after setup finished and still restores scroll', async () => {
  const image = Promise.withResolvers<FakeImage>();
  const steps: string[] = [];
  let captureStarted = false;
  let timedOut = false;
  const guest = fakeGuest({
    respond: async () => {
      steps.push('setup');
      return { result: { value: 'ready' } };
    },
    capture: async () => {
      steps.push('capture');
      captureStarted = true;
      return timedOut ? fakeImage('QUJD') : image.promise;
    },
  });
  const isolated = guest.executeJavaScriptInIsolatedWorld;
  guest.executeJavaScriptInIsolatedWorld = async (world, scripts) => {
    if (!scripts[0]?.code.includes('onlookCaptureScroll')) return isolated(world, scripts);
    steps.push(scripts[0].code.includes('delete') ? 'restore' : 'save');
    return true;
  };
  const withDeadline = <Value>(work: Promise<Value>, ms: number, reason?: string): Promise<Value> => {
    if (captureStarted && !timedOut) {
      timedOut = true;
      expect(ms).toBe(4_000);
      return Promise.reject(new Error(reason ?? 'missing capture timeout reason'));
    }
    return work;
  };
  const revealed: RevealFacts = { viewMoved: false, revealMs: 0, geometry: null };
  const result = await captureGuest({ ...deps(guest, 1), setupScript: 'scrollTo(0, 900)', withDeadline, revealed });
  expect(result).toMatchObject({
    ok: false,
    reason: expect.stringContaining('FRAME_CAPTURE_TIMEOUT:'),
    setup: { ok: true, value: '"ready"' },
  });
  expect(revealed.stalledStep).toBe('capture');
  expect(steps).toEqual(['save', 'setup', 'capture', 'restore']);
  expect(guest.attached).toBe(false);
  expect((await evaluateInGuest({ ...deps(guest, 1), withDeadline: passDeadline }, '1 + 1')).ok).toBe(true);
  expect((await captureGuest({ ...deps(guest, 1), withDeadline: passDeadline })).ok).toBe(true);
});

it('does not restore the previous document after setup navigates', async () => {
  const makePage = (top: number) => {
    const page = { scrollX: 0, scrollY: top, document: { querySelectorAll: () => [] }, window: { scrollTo: ({ top }: { top: number }) => { page.scrollY = top; } } };
    return page;
  };
  let page = makePage(120);
  const previous = page;
  const guest = fakeGuest({ respond: async () => {
    page.scrollY = 900;
    page = makePage(250);
    throw new Error('Execution context was destroyed');
  } });
  const isolated = guest.executeJavaScriptInIsolatedWorld;
  guest.executeJavaScriptInIsolatedWorld = async (world, scripts) => {
    const code = scripts[0]?.code;
    return code?.includes('onlookCaptureScroll') ? runInNewContext(code, page) : isolated(world, scripts);
  };
  const result = await captureGuest({ ...deps(guest, 1), setupScript: 'location.reload()', withDeadline: passDeadline });
  expect(result.ok).toBe(true);
  expect(result.setup).toMatchObject({ ok: true, navigatedTo: 'http://localhost:3000/' });
  expect(previous.scrollY).toBe(900);
  expect(page.scrollY).toBe(250);
});

it('discards a capture cancelled mid-flight, restores scroll, and allows the next command', async () => {
  const turn = new AbortController();
  const capturing = Promise.withResolvers<void>();
  const image = Promise.withResolvers<FakeImage>();
  const guest = fakeGuest({
    capture: () => { capturing.resolve(); return image.promise; },
  });
  const isolated = guest.executeJavaScriptInIsolatedWorld;
  let restored = false;
  guest.executeJavaScriptInIsolatedWorld = async (world, scripts) => {
    if (!scripts[0]?.code.includes('onlookCaptureScroll')) return isolated(world, scripts);
    if (scripts[0].code.includes('delete')) restored = true;
    return true;
  };
  const result = captureGuest({ ...deps(guest, 1), setupScript: 'scrollTo(0, 900)', signal: turn.signal, withDeadline: passDeadline });
  await capturing.promise;
  turn.abort();
  image.resolve(fakeImage('QUJD'));
  expect(await result).toMatchObject({ ok: false, reason: 'the capture was cancelled' });
  expect(restored).toBe(true);
  expect(guest.attached).toBe(false);
  expect((await evaluateInGuest({ ...deps(guest, 1), withDeadline: passDeadline }, '1 + 1')).ok).toBe(true);
  expect((await captureGuest({ ...deps(guest, 1), withDeadline: passDeadline })).ok).toBe(true);
});

// No default for `webContentsId`: a default fires on an explicit `undefined` and hollows the unaddressable case.
const deps = (guest: FakeGuest | undefined, webContentsId?: number) => ({
  frameId: 'frame-a',
  webContentsId,
  guests: sourceFor(guest),
});

const addressable = (guest: FakeGuest | undefined) => deps(guest, 7);

describe('Sample canvas guests', () => {
  it('evaluates and captures only the Sample the canvas object owns', async () => {
    const guest = fakeGuest({ session: session.fromPartition(ARTIFACTS_PARTITION), url: 'studio-artifact://artifact-a/pages/index.html' });
    const own = { ...addressable(guest), sampleId: 'artifact-a' };
    expect((await evaluateInGuest(own, '1')).ok).toBe(true);
    expect((await captureGuest(own)).ok).toBe(true);
    for (const sampleId of [undefined, 'artifact-b']) {
      const wrong = { ...addressable(guest), ...(sampleId === undefined ? {} : { sampleId }) };
      expect((await evaluateInGuest(wrong, '1')).ok).toBe(false);
      expect((await captureGuest(wrong)).ok).toBe(false);
    }
  });
  it('rejects Sample identities on frames, other sessions, and other URL authorities', async () => {
    for (const options of [
      { url: 'studio-artifact://artifact-a/pages/index.html' },
      { session: session.fromPartition(ARTIFACTS_PARTITION), url: 'http://localhost:3000/' },
      { session: session.fromPartition(ARTIFACTS_PARTITION), url: 'studio-artifact://artifact-a.other/pages/index.html' },
      { session: session.fromPartition(ARTIFACTS_PARTITION), url: 'studio-artifact://user@artifact-a/pages/index.html' },
    ]) {
      const guest = fakeGuest(options);
      const asked = { ...addressable(guest), sampleId: 'artifact-a' };
      expect((await evaluateInGuest(asked, '1')).ok).toBe(false);
      expect((await captureGuest(asked)).ok).toBe(false);
      expect(guest.attachCount).toBe(0);
      expect(guest.captureRects).toHaveLength(0);
    }
  });
});

const forThumbnail = (guest: FakeGuest | undefined, deadlineMs = 1_000) => ({
  ...addressable(guest),
  deadlineMs,
});

describe('resolving a frame to a page', () => {
  it('refuses a frame with no mirrored webContents id', async () => {
    const guest = fakeGuest();
    const result = await evaluateInGuest(deps(guest), '1');
    expect(result.ok).toBe(false);
    expect(guest.attachCount).toBe(0);
  });

  it('refuses an id that resolves to nothing — the guest died in the push gap', async () => {
    const result = await evaluateInGuest(addressable(undefined), '1');
    expect(result.ok).toBe(false);
  });

  it('refuses a destroyed guest rather than attaching to it', async () => {
    const guest = fakeGuest({ destroyed: true });
    const result = await evaluateInGuest(addressable(guest), '1');
    expect(result.ok).toBe(false);
    expect(guest.attachCount).toBe(0);
  });
});

describe('the attachment lifecycle', () => {
  it('detaches after a command that threw in the page', async () => {
    const guest = fakeGuest({
      respond: async () => ({
        exceptionDetails: { exception: { description: 'ReferenceError: nope' } },
      }),
    });
    const result = await evaluateInGuest(addressable(guest), 'nope');
    expect(result.ok).toBe(false);
    expect(guest.attached).toBe(false);
    expect(guest.detachCount).toBe(1);
  });

  it('detaches after the transport itself throws mid-command', async () => {
    const guest = fakeGuest({
      respond: async () => {
        throw new Error('target closed');
      },
    });
    const result = await evaluateInGuest(addressable(guest), '1');
    expect(result.ok).toBe(false);
    expect(guest.attached).toBe(false);
    expect(guest.detachCount).toBe(1);
  });

  it('reports an attach that throws as a refusal, not a crash', async () => {
    const guest = fakeGuest({ attachThrows: 'cannot attach' });
    const result = await evaluateInGuest(addressable(guest), '1');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('cannot attach');
  });

  it('refuses a page somebody else is already debugging, without detaching them', async () => {
    const guest = fakeGuest({ alreadyAttached: true });
    const result = await evaluateInGuest(addressable(guest), '1');
    expect(result.ok).toBe(false);
    expect(guest.detachCount).toBe(0);
    expect(guest.attached).toBe(true);
  });
});

describe('evaluate', () => {
  it('serializes a value the way the renderer half did', async () => {
    const guest = fakeGuest({
      respond: async () => ({ result: { value: { a: 1 } } }),
    });
    const result = await evaluateInGuest(addressable(guest), '({a:1})');
    expect(result).toEqual({ ok: true, value: '{"a":1}' });
  });

  it('answers the string "undefined" for a script with no value', async () => {
    const guest = fakeGuest({ respond: async () => ({ result: {} }) });
    expect(await evaluateInGuest(addressable(guest), 'void 0')).toEqual({
      ok: true,
      value: 'undefined',
    });
  });

  it('relays what the page threw', async () => {
    const guest = fakeGuest({
      respond: async () => ({
        exceptionDetails: { exception: { description: 'TypeError: x is not a function' } },
      }),
    });
    const result = await evaluateInGuest(addressable(guest), 'x()');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('TypeError: x is not a function');
  });
});

describe('a page that navigates while a script runs', () => {
  const navigatingGuest = (loss: string) => {
    let evaluations = 0;
    const guest: FakeGuest = fakeGuest({
      url: 'http://localhost:3000/menu',
      respond: async (method) => {
        if (method !== 'Runtime.evaluate') return {};
        evaluations += 1;
        guest.loading = true;
        setTimeout(() => guest.stopLoading(), 5);
        throw new Error(loss);
      },
    });
    return { guest, evaluations: () => evaluations };
  };

  it.each(['Inspected target navigated or closed', 'Execution context was destroyed.'])(
    'answers that the page loaded again once it has, running the script once (%s)',
    async (loss) => {
      const { guest, evaluations } = navigatingGuest(loss);
      const result = await evaluateInGuest(addressable(guest), 'location.reload(); await wait(800)');
      expect(result).toEqual({ ok: true, navigatedTo: 'http://localhost:3000/menu' });
      expect(guest.loading).toBe(false);
      expect(evaluations()).toBe(1);
    },
  );

  it('says the page is still loading when it has not finished by the bound', async () => {
    const guest = fakeGuest({
      respond: async (method) => {
        if (method !== 'Runtime.evaluate') return {};
        guest.loading = true;
        throw new Error('Inspected target navigated or closed');
      },
    });
    const result = await evaluateInGuest({ ...addressable(guest), navigationLoadMs: 5 }, 'location.reload(); await wait(800)');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('still loading');
  });

  it('keeps a page that went away a failure', async () => {
    const guest = fakeGuest({
      respond: async (method) => {
        if (method !== 'Runtime.evaluate') return {};
        guest.destroyed = true;
        throw new Error('Inspected target navigated or closed');
      },
    });
    expect((await evaluateInGuest(addressable(guest), 'window.close()')).ok).toBe(false);
  });
});

/** A tab renderer that answers every step at once, moving the view to a camera the frame paints whole under. */
function hostedBy(guest: FakeGuest, log: string[], hidden = false): () => void {
  const tab = { width: 1200, height: 500 };
  const frame = { width: 1512, height: 982 };
  const at = (zoom: number) => ({ tab, pane: { left: 0, top: 0 }, frame, rect: { left: 100, top: 80, width: frame.width * zoom, height: frame.height * zoom }, hidden });
  const replies = { check: { state: 'needs-move', geometry: at(0.9) }, move: { state: 'moved', geometry: at(0.6) }, restore: { state: 'restored' } };
  const listeners = new Set<(event: unknown, answer: unknown) => void>();
  const host = {
    id: 9_000 + log.length,
    mainFrame: {},
    isDestroyed: () => false,
    capturePage: async () => {
      log.push('warm');
      return fakeImage('');
    },
    ipc: {
      on: (_channel: string, listener: (event: unknown, answer: unknown) => void) => listeners.add(listener),
      removeListener: (_channel: string, listener: (event: unknown, answer: unknown) => void) => listeners.delete(listener),
    },
    send: (_channel: string, request: { requestId: number; step: keyof typeof replies }) => {
      log.push(request.step);
      queueMicrotask(() => {
        for (const listener of [...listeners]) listener({ sender: host, senderFrame: host.mainFrame }, { requestId: request.requestId, step: request.step, ...replies[request.step] });
      });
    },
  };
  guest.hostWebContents = host;
  seatTabFreezer(async () => {
    log.push('freeze');
    return { state: 'held', lift: () => log.push('unfreeze') };
  });
  return () => seatTabFreezer(undefined);
}

describe('a Frame whose tab view is reported hidden (ONL-3479)', () => {
  const facts = (hiddenViewsDraw: boolean) => () => ({ minimized: true, tabShown: true, hiddenViewsDraw });

  it('is refused as not drawing, naming the window state main reads, when main is not keeping hidden views drawn', async () => {
    const log: string[] = [];
    const guest = fakeGuest();
    const unseat = hostedBy(guest, log, true);
    seatTabDrawing(facts(false));
    const revealed: RevealFacts = { viewMoved: false, revealMs: 0, geometry: null };
    try {
      const result = await captureGuest({ ...addressable(guest), revealed });
      expect(!result.ok && result.reason.startsWith(NOT_DRAWING_PREFIX)).toBe(true);
      expect(!result.ok && result.reason).toContain('minimized');
      expect(revealed.notDrawing).toBe('minimized');
      expect(log).not.toContain('move');
    } finally {
      unseat();
      seatTabDrawing(undefined);
    }
  });

  it('is moved, warmed and captured live when main launched with hidden views kept drawing', async () => {
    const log: string[] = [];
    const guest = fakeGuest();
    const unseat = hostedBy(guest, log, true);
    seatTabDrawing(facts(true));
    try {
      expect(await captureGuest(addressable(guest))).toEqual({ ok: true, pngBase64: 'iVBORw0KGgo=' });
      expect(log).toContain('move');
      expect(log).toContain('warm');
    } finally {
      unseat();
      seatTabDrawing(undefined);
    }
  });

  it('is refused as behind another tab even when main keeps hidden windows drawn, since a background tab never draws a move', async () => {
    const log: string[] = [];
    const guest = fakeGuest();
    const unseat = hostedBy(guest, log, true);
    seatTabDrawing(() => ({ minimized: false, tabShown: false, hiddenViewsDraw: true }));
    try {
      const result = await captureGuest(addressable(guest));
      expect(!result.ok && result.reason).toContain('behind another tab');
      expect(log).not.toContain('move');
    } finally {
      unseat();
      seatTabDrawing(undefined);
    }
  });

  it('gives a clip the not-drawing reason, and still the picture from the Frame’s last load', async () => {
    const log: string[] = [];
    const guest = fakeGuest({ isolated: async () => ({ width: 800, height: 600, ratio: 1, targets: [{ rect: { x: 0, y: 0, width: 10, height: 10 }, visible: true, inView: true }] }) });
    const unseat = hostedBy(guest, log, true);
    seatTabDrawing(() => ({ minimized: false, tabShown: false, hiddenViewsDraw: false }));
    const tile = fakeImage('dGlsZQ==', false, { width: 144, height: 112 });
    try {
      const clip = await clipGuest({ ...addressable(guest), targets: [{ selector: '.card' }], remembered: () => tile as never });
      expect(clip.ok).toBe(false);
      expect(!clip.ok && clip.reason.startsWith(NOT_DRAWING_PREFIX)).toBe(true);
      expect(!clip.ok && clip.reason).toContain('behind another tab');
      expect(!clip.ok && clip.remembered).toEqual(Buffer.from('dGlsZQ==', 'base64'));
    } finally {
      unseat();
      seatTabDrawing(undefined);
    }
  });
});

describe('a capture that moves the view', () => {
  it('captures the settled size when an off-screen frame resizes while its view is being revealed', async () => {
    const log: string[] = [];
    const phone = { width: 390, height: 844, ratio: 1 };
    const guest = fakeGuest({
      isolated: async () => log.includes('move') ? phone : { width: 800, height: 600, ratio: 1 },
      capture: async () => fakeImage('iVBORw0KGgo=', false, phone),
    });
    const unseat = hostedBy(guest, log);
    try {
      expect(await captureGuest(addressable(guest))).toEqual({ ok: true, pngBase64: 'iVBORw0KGgo=' });
      expect(guest.captureRects.at(-1)).toEqual({ x: 0, y: 0, width: 390, height: 844 });
      expect(log.filter(step => step === 'restore')).toHaveLength(2);
      expect(log.filter(step => step === 'unfreeze')).toHaveLength(2);
    } finally {
      unseat();
    }
  });

  it('reads the page before the freeze and after it lifts, so only the shot runs under the moved view (ONL-3031)', async () => {
    const log: string[] = [];
    const guest = fakeGuest({
      capture: async () => { log.push('shoot'); return fakeImage('iVBORw0KGgo='); },
      isolated: async () => { log.push('read'); return { width: 800, height: 600, ratio: 1 }; },
    });
    const unseat = hostedBy(guest, log);
    try {
      expect((await captureGuest(addressable(guest))).ok).toBe(true);
    } finally {
      unseat();
    }
    expect(log).toEqual(['read', 'check', 'freeze', 'move', 'shoot', 'restore', 'unfreeze', 'read']);
  });

  it('reads a clip\'s selectors before the freeze, so only the shot runs under the moved view (ONL-3031)', async () => {
    const log: string[] = [];
    const guest = fakeGuest({
      capture: async () => { log.push('shoot'); return fakeImage('iVBORw0KGgo='); },
      isolated: async () => { log.push('read'); return { width: 800, height: 600, ratio: 1, targets: [{ rect: { x: 100, y: 100, width: 200, height: 150 }, visible: true, inView: true }] }; },
    });
    const unseat = hostedBy(guest, log);
    try {
      const clip = await clipGuest({ ...addressable(guest), targets: [{ selector: '.gallery-item' }] });
      expect(clip.ok).toBe(true);
    } finally {
      unseat();
    }
    expect(log).toEqual(['shoot', 'read', 'check', 'freeze', 'move', 'shoot', 'restore', 'unfreeze']);
  });
});

describe('capture', () => {
  it('returns the png the page rendered, over capturePage and never the debugger (ONL-2304)', async () => {
    const guest = fakeGuest({ capture: async () => fakeImage('iVBORw0KGgo=') });
    expect(await captureGuest(addressable(guest))).toEqual({
      ok: true,
      pngBase64: 'iVBORw0KGgo=',
    });
    expect(guest.attachCount).toBe(0);
    expect(guest.captureRects).toEqual([{ x: 0, y: 0, width: 800, height: 600 }]);
  });

  it('captures a page somebody else is debugging, since it attaches nothing', async () => {
    const guest = fakeGuest({ alreadyAttached: true });
    expect((await captureGuest(addressable(guest))).ok).toBe(true);
    expect(guest.attached).toBe(true);
    expect(guest.detachCount).toBe(0);
  });

  it('refuses an empty image rather than answering with nothing', async () => {
    const guest = fakeGuest({ capture: async () => fakeImage('', true) });
    const result = await captureGuest(addressable(guest));
    expect(result.ok).toBe(false);
    expect(guest.attached).toBe(false);
  });

  it('a capture that never settles answers a refusal at the deadline', async () => {
    const guest = fakeGuest({ capture: () => new Promise(() => undefined) });
    const result = await captureGuest({ ...addressable(guest), deadlineMs: 20 });
    expect(result.ok).toBe(false);
  });

  it('reports a capture that threw as a refusal naming the error', async () => {
    const guest = fakeGuest({ capture: () => Promise.reject(new Error('Current display surface not available for capture')) });
    const result = await captureGuest(addressable(guest));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('FRAME_NOT_VISIBLE');
      expect(result.reason).toContain('read the page with evaluate_in_frame');
      expect(result.reason).toContain('Current display surface not available for capture');
    }
  });

  it('still refuses a retired id before capturing', async () => {
    let captured = 0;
    const retired = fakeGuest({ type: 'window', capture: async () => { captured += 1; return fakeImage('iVBORw0KGgo='); } });
    expect((await captureGuest(addressable(retired))).ok).toBe(false);
    expect(captured).toBe(0);
  });

  it('photographs and runs a script on a page at any address, where the code mapper stays on local ones (ONL-2658)', async () => {
    for (const url of ['https://example.com/', 'http://192.168.1.20:3000/', 'http://100.101.102.103:5173/']) {
      const guest = fakeGuest({ url, respond: async () => ({ result: { value: 1 } }) });
      expect(await captureGuest(addressable(guest))).toEqual({ ok: true, pngBase64: 'iVBORw0KGgo=' });
      expect((await evaluateInGuest(addressable(guest), '1')).ok).toBe(true);
      const mapped = await evaluateInGuest({ ...addressable(guest), localOnly: true }, '1');
      expect(!mapped.ok && mapped.reason).toContain('not a local address');
    }
  });

  it('maps claimed previews using the guest’s host project, not its own contents id', async () => {
    const ownerId = 71_001;
    views.register(ownerId, '/project-a', { send: () => undefined });
    views.register(7, '/project-b', { send: () => undefined });
    try {
      for (const url of ['https://preview.example.test/design', 'https://web.localhost/design?theme=dark', 'http://api.web.localhost:1355/design']) {
        const checked: [string, string][] = [];
        const guest = fakeGuest({ url, respond: async () => ({ result: { value: 1 } }) });
        guest.hostWebContents = { id: ownerId };
        const projectOwnsPage = (cwd: string, candidate: string): boolean => {
          checked.push([cwd, candidate]);
          return cwd === '/project-a' && new URL(candidate).origin === new URL(url).origin;
        };
        expect(await evaluateInGuest({ ...addressable(guest), localOnly: true, projectOwnsPage }, '1')).toEqual({ ok: true, value: '1' });
        expect(checked).toEqual([['/project-a', url], ['/project-a', url]]);
        expect(guest.attachCount).toBe(1);
      }
    } finally {
      views.unregister(ownerId);
      views.unregister(7);
    }
  });

  it('does not map unclaimed named hosts, including localhost subdomains', async () => {
    const ownerId = 71_002;
    views.register(ownerId, '/project-a', { send: () => undefined });
    try {
      for (const url of ['https://preview.example.test/', 'https://web.localhost/', 'http://api.web.localhost:1355/']) {
        const guest = fakeGuest({ url });
        guest.hostWebContents = { id: ownerId };
        const result = await evaluateInGuest({ ...addressable(guest), localOnly: true, projectOwnsPage: () => false }, '1');
        expect(!result.ok && result.reason).toContain('not a local address');
        expect(guest.attachCount).toBe(0);
      }
    } finally { views.unregister(ownerId); }
  });

  it('does not borrow another registered project when the guest has no owner', async () => {
    views.register(7, '/project-b', { send: () => undefined });
    try {
      const guest = fakeGuest({ url: 'https://preview.example.test/' });
      const result = await evaluateInGuest({ ...addressable(guest), localOnly: true, projectOwnsPage: () => true }, '1');
      expect(result.ok).toBe(false);
      expect(guest.attachCount).toBe(0);
    } finally { views.unregister(7); }
  });

  it('retains code mapping on HTTP and HTTPS loopback without a preview claim', async () => {
    for (const url of ['http://localhost:3000/', 'https://127.0.0.1/', 'http://[::1]:3000/', 'http://0.0.0.0:3000/']) {
      const guest = fakeGuest({ url, respond: async () => ({ result: { value: 1 } }) });
      expect(await evaluateInGuest({ ...addressable(guest), localOnly: true, projectOwnsPage: () => false }, '1')).toEqual({ ok: true, value: '1' });
    }
  });

  it('refuses a script in a page that is not a web page', async () => {
    const guest = fakeGuest({ url: 'file:///etc/hosts' });
    expect((await evaluateInGuest(addressable(guest), '1')).ok).toBe(false);
    expect(guest.attachCount).toBe(0);
  });

  it('pictures the whole frame for a target it cannot clip, and says why (ONL-2977)', async () => {
    const guest = fakeGuest({
      isolated: async () => ({ width: 800, height: 600, ratio: 1, targets: [{ rect: { x: 100, y: 100, width: 200, height: 150 }, visible: true, inView: true }, { rect: { x: 100, y: 900, width: 200, height: 150 }, visible: true }, { stale: true }] }),
    });
    const clip = await clipGuest({ ...addressable(guest), targets: [{ selector: '.card' }, { ref: 'e9', expect: { role: 'link', name: 'Paywall' } }, { ref: 'e4', expect: null }] });
    expect(clip.ok && clip.targets.map(({ source, missed }) => [source, missed ?? null])).toEqual([['element', null], ['frame', 'not-in-view'], ['frame', 'stale-ref']]);
  });

  it('falls back to the frame’s picture from its last load when the capture fails (ONL-2977)', async () => {
    const guest = fakeGuest({ capture: () => Promise.reject(new Error('Current display surface not available for capture')) });
    const tile = fakeImage('dGlsZQ==', false, { width: 144, height: 112 });
    const clip = await clipGuest({ ...addressable(guest), targets: [{}], remembered: () => tile as never });
    expect(clip.ok).toBe(false);
    expect(!clip.ok && clip.remembered).toEqual(Buffer.from('dGlsZQ==', 'base64'));
    expect(!clip.ok && clip.reason).toContain('Current display surface');
  });

  it('reads a frame in Studio’s own world, never through the debugger', async () => {
    const answered = { url: 'https://example.com/', width: 800, height: 600, scrollY: 0, pageHeight: 600, truncated: false, items: [{ depth: 0, role: 'link', name: 'Home', ref: 'e1', place: 'in' as const }] };
    const guest = fakeGuest({ url: 'https://example.com/', alreadyAttached: true, isolated: async () => answered });
    expect(await readGuestFrame(addressable(guest))).toEqual({ ok: true, read: answered });
    expect(guest.attachCount).toBe(0);
    expect((await readGuestFrame(addressable(fakeGuest({ url: 'file:///etc/hosts', isolated: async () => answered })))).ok).toBe(false);
  });

  it('clips an element on a page at any address', async () => {
    for (const url of ['https://mobbin.com/discover', 'http://192.168.1.20:3000/']) {
      const guest = fakeGuest({
        url,
        isolated: async () => ({ width: 800, height: 600, ratio: 1, targets: [{ rect: { x: 100, y: 100, width: 200, height: 150 }, visible: true, inView: true }] }),
      });
      const clip = await clipGuest({ ...addressable(guest), targets: [{ selector: '.gallery-item' }] });
      expect(clip.ok && clip.targets.map((target) => target.ok)).toEqual([true]);
    }
  });

  it('refuses a reused id now held by a webview outside the Frames session, on every path', async () => {
    let captured = 0;
    const artifact = fakeGuest({
      session: session.fromPartition(ARTIFACTS_PARTITION),
      capture: async () => { captured += 1; return fakeImage('iVBORw0KGgo='); },
    });
    expect((await captureGuest(addressable(artifact))).ok).toBe(false);
    expect((await captureGuestForThumbnail(forThumbnail(artifact))).ok).toBe(false);
    expect((await evaluateInGuest(addressable(artifact), '1')).ok).toBe(false);
    expect(captured).toBe(0);
    expect(artifact.attachCount).toBe(0);
  });

  it('encodes the full-size image, so the thumbnail source cap never reaches the agent', async () => {
    const source = fakeImage('iVBORw0KGgo=', false, { width: 4096, height: 4096 });
    const guest = fakeGuest({ capture: async () => source, viewport: { width: 4096, height: 4096 } });
    expect(await captureGuest(addressable(guest))).toEqual({ ok: true, pngBase64: 'iVBORw0KGgo=' });
    expect(source.resizes).toEqual([]);
    expect(source.pngReads).toBe(1);
  });

  it('answers a capture that settles late when no deadline is passed', async () => {
    const guest = fakeGuest({
      capture: () =>
        new Promise((settle) => {
          setTimeout(() => settle(fakeImage('iVBORw0KGgo=')), 60);
        }),
    });
    expect((await captureGuest(addressable(guest))).ok).toBe(true);
  });

  for (const [placement, size] of [
    ['off-screen strip', { width: 800, height: 40 }],
    ['partly visible corner', { width: 120, height: 80 }],
    ['far off-canvas empty surface', { width: 0, height: 0 }],
  ] as const) {
    it(`refuses an ${placement} instead of encoding a partial image`, async () => {
      const image = fakeImage('iVBORw0KGgo=', false, size);
      const guest = fakeGuest({ capture: async () => image });
      const result = await captureGuest(addressable(guest));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toContain('FRAME_NOT_VISIBLE');
        expect(result.reason).toContain(`${size.width}x${size.height}`);
        expect(result.reason).toContain('800x600');
        expect(result.reason).toContain('read the page with evaluate_in_frame');
      }
      expect(image.pngReads).toBe(0);
    });
  }

  it('checks every repeated capture even after the same frame returned a complete image', async () => {
    const sizes = [{ width: 800, height: 600 }, { width: 800, height: 30 }, { width: 800, height: 600 }];
    const guest = fakeGuest({ capture: async () => fakeImage('iVBORw0KGgo=', false, sizes.shift()!) });
    const results = [];
    while (sizes.length > 0) results.push((await captureGuest(addressable(guest))).ok);
    expect(results).toEqual([true, false, true]);
  });

  it('names a stalled capture separately from a frame that is not visible, and the step it stalled on', async () => {
    const guest = fakeGuest({ capture: () => new Promise(() => undefined) });
    const revealed: RevealFacts = { viewMoved: false, revealMs: 0, geometry: null };
    const result = await captureGuest({ ...addressable(guest), deadlineMs: 10, revealed });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('FRAME_CAPTURE_TIMEOUT');
    expect(revealed.stalledStep).toBe('capture');
  });

  it('bounds the viewport read as well as the image capture, and names the read as the stalled step', async () => {
    const guest = fakeGuest({ isolated: () => new Promise(() => undefined) });
    const revealed: RevealFacts = { viewMoved: false, revealMs: 0, geometry: null };
    const result = await captureGuest({ ...addressable(guest), deadlineMs: 10, revealed });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('FRAME_CAPTURE_TIMEOUT');
    expect(revealed.stalledStep).toBe('viewport-read');
  });

  it('does not start a capture after its viewport read timed out, and later calls recover', async () => {
    let finishRead: ((value: unknown) => void) | undefined;
    let reads = 0;
    const guest = fakeGuest({ isolated: () => ++reads === 1
      ? new Promise(resolve => { finishRead = resolve; })
      : Promise.resolve({ width: 800, height: 600, ratio: 1 }) });
    expect((await captureGuest({ ...addressable(guest), deadlineMs: 10 })).ok).toBe(false);
    finishRead?.({ width: 800, height: 600, ratio: 1 });
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(guest.captureRects).toEqual([]);
    expect((await captureGuest(addressable(guest))).ok).toBe(true);
  });

  for (const viewport of [{ width: 0, height: 600 }, { width: Infinity, height: 600 }, { width: 800.5, height: 600 }]) {
    it(`refuses an unusable viewport width of ${viewport.width} before capture`, async () => {
      const guest = fakeGuest({ viewport });
      expect((await captureGuest(addressable(guest))).ok).toBe(false);
      expect(guest.captureRects).toEqual([]);
    });
  }

  it('refuses a viewport that keeps changing after one retry instead of comparing with a stale size', async () => {
    let reads = 0;
    const guest = fakeGuest({ isolated: async () => ({ width: ++reads % 2 === 1 ? 800 : 900, height: 600, ratio: 1 }) });
    const result = await captureGuest(addressable(guest));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('FRAME_VIEWPORT_CHANGED');
    expect(guest.captureRects).toHaveLength(2);
    expect(guest.isolatedReads).toBe(4);
  });

  it('discards the old-size image and returns only the complete image from the settled viewport', async () => {
    let reads = 0;
    const oldImage = fakeImage('b2xk', false, { width: 800, height: 600 });
    const settledImage = fakeImage('bmV3', false, { width: 390, height: 844 });
    const guest = fakeGuest({
      isolated: async () => ++reads === 1 ? { width: 800, height: 600, ratio: 1 } : { width: 390, height: 844, ratio: 1 },
      capture: async () => reads === 1 ? oldImage : settledImage,
    });
    expect(await captureGuest(addressable(guest))).toEqual({ ok: true, pngBase64: 'bmV3' });
    expect(oldImage.pngReads).toBe(0);
    expect(settledImage.pngReads).toBe(1);
    expect(guest.captureRects).toEqual([
      { x: 0, y: 0, width: 800, height: 600 },
      { x: 0, y: 0, width: 390, height: 844 },
    ]);
  });

  it('still refuses a partial image after the resize settles', async () => {
    let reads = 0;
    const partial = fakeImage('b2xk', false, { width: 800, height: 600 });
    const guest = fakeGuest({
      isolated: async () => ({ width: ++reads === 1 ? 800 : 900, height: 600, ratio: 1 }),
      capture: async () => partial,
    });
    const result = await captureGuest(addressable(guest));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('FRAME_NOT_VISIBLE');
    expect(guest.captureRects).toHaveLength(2);
    expect(partial.pngReads).toBe(0);
  });

  it('captures at the new display scale after it settles', async () => {
    let reads = 0;
    const image = fakeImage('bmV3', false, { width: 1600, height: 1200 });
    const guest = fakeGuest({
      isolated: async () => ({ width: 800, height: 600, ratio: ++reads === 1 ? 1 : 2 }),
      capture: async () => image,
    });
    expect(await captureGuest(addressable(guest))).toEqual({ ok: true, pngBase64: 'bmV3' });
    expect(image.pngReads).toBe(1);
    expect(guest.captureRects).toHaveLength(2);
  });

  it('never returns an image of a page that navigated away during capture', async () => {
    const image = fakeImage('iVBORw0KGgo=');
    const guest = fakeGuest({ capture: async () => {
      guest.getURL = () => 'https://example.com/';
      return image;
    } });
    const result = await captureGuest(addressable(guest));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('FRAME_PAGE_CHANGED');
    expect(image.pngReads).toBe(0);
    expect(guest.captureRects).toHaveLength(1);
  });

  for (const ratio of [1.25, 1.5, 2]) {
    it(`accepts a complete bitmap at device scale ${ratio} without resizing it`, async () => {
      const image = fakeImage('iVBORw0KGgo=', false, { width: Math.round(800 * ratio), height: Math.round(600 * ratio) });
      const guest = fakeGuest({ viewport: { width: 800, height: 600, ratio }, capture: async () => image });
      expect((await captureGuest(addressable(guest))).ok).toBe(true);
      expect(guest.captureRects).toEqual([{ x: 0, y: 0, width: 800, height: 600 }]);
      expect(image.resizes).toEqual([]);
    });

    it(`refuses a cropped bitmap even at device scale ${ratio}`, async () => {
      const image = fakeImage('iVBORw0KGgo=', false, { width: Math.round(800 * ratio), height: Math.round(600 * ratio) - 1 });
      const guest = fakeGuest({ viewport: { width: 800, height: 600, ratio }, capture: async () => image });
      const result = await captureGuest(addressable(guest));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain('FRAME_NOT_VISIBLE');
      expect(image.pngReads).toBe(0);
    });
  }

  it('captures the whole guest in DIPs when page zoom changes its CSS viewport', async () => {
    const image = fakeImage('iVBORw0KGgo=', false, { width: 1600, height: 1200 });
    const guest = fakeGuest({ zoom: 1.25, viewport: { width: 640, height: 480, ratio: 2.5 }, capture: async () => image });
    expect((await captureGuest(addressable(guest))).ok).toBe(true);
    expect(guest.captureRects).toEqual([{ x: 0, y: 0, width: 800, height: 600 }]);
  });

  it('refuses a device scale that keeps changing after one retry', async () => {
    let reads = 0;
    const guest = fakeGuest({ isolated: async () => ({ width: 800, height: 600, ratio: ++reads % 2 === 1 ? 1 : 2 }) });
    const result = await captureGuest(addressable(guest));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('FRAME_VIEWPORT_CHANGED');
    expect(guest.captureRects).toHaveLength(2);
  });
});

describe('the thumbnail capture', () => {
  it('photographs a frame on a remote address', async () => {
    const guest = fakeGuest({ url: 'https://accounts.google.com/signin' });
    expect((await captureGuestForThumbnail(forThumbnail(guest))).ok).toBe(true);
  });

  it('still refuses a destroyed guest, a holder that is not a webview, and an unaddressable frame', async () => {
    let captured = 0;
    const count = async (): Promise<FakeImage> => {
      captured += 1;
      return fakeImage('iVBORw0KGgo=');
    };
    expect((await captureGuestForThumbnail(forThumbnail(fakeGuest({ destroyed: true, capture: count })))).ok).toBe(false);
    expect((await captureGuestForThumbnail(forThumbnail(fakeGuest({ type: 'window', capture: count })))).ok).toBe(false);
    expect((await captureGuestForThumbnail(forThumbnail(undefined))).ok).toBe(false);
    expect((await captureGuestForThumbnail({ ...forThumbnail(fakeGuest({ capture: count })), webContentsId: undefined })).ok).toBe(false);
    expect(captured).toBe(0);
  });

  it('hands the image over, reading none of its pixels', async () => {
    const source = fakeImage('iVBORw0KGgo=', false, { width: 800, height: 600 });
    const result = await captureGuestForThumbnail(forThumbnail(fakeGuest({ capture: async () => source })));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.image.getSize()).toEqual({ width: 800, height: 600 });
    expect(source.pngReads).toBe(0);
  });

  it('caps a source over the long edge before anything reads it, preserving its aspect', async () => {
    const source = fakeImage('iVBORw0KGgo=', false, { width: 4096, height: 2048 });
    const result = await captureGuestForThumbnail(forThumbnail(fakeGuest({ capture: async () => source })));
    expect(source.resizes).toEqual([{ width: THUMBNAIL_SOURCE_MAX_EDGE, height: 1024 }]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.image.getSize()).toEqual({ width: 2048, height: 1024 });
    expect(source.pngReads).toBe(0);
  });

  it('caps a tall source on its own long edge', async () => {
    const source = fakeImage('iVBORw0KGgo=', false, { width: 1500, height: 6000 });
    await captureGuestForThumbnail(forThumbnail(fakeGuest({ capture: async () => source })));
    expect(source.resizes).toEqual([{ width: 512, height: THUMBNAIL_SOURCE_MAX_EDGE }]);
  });

  it('does not upscale a source already inside the cap', async () => {
    const source = fakeImage('iVBORw0KGgo=', false, { width: 640, height: 480 });
    const result = await captureGuestForThumbnail(forThumbnail(fakeGuest({ capture: async () => source })));
    expect(source.resizes).toEqual([]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.image.getSize()).toEqual({ width: 640, height: 480 });
  });

  it('answers at the passed deadline, never at the agent command default', async () => {
    const guest = fakeGuest({ capture: () => new Promise(() => undefined) });
    const startedAt = Date.now();
    const result = await captureGuestForThumbnail(forThumbnail(guest, 20));
    expect(result.ok).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it('refuses an empty image rather than answering with nothing', async () => {
    const guest = fakeGuest({ capture: async () => fakeImage('', true) });
    expect((await captureGuestForThumbnail(forThumbnail(guest))).ok).toBe(false);
  });

  it('reports a capture that threw as a refusal rather than throwing into the caller', async () => {
    const guest = fakeGuest({ capture: () => Promise.reject(new Error('display surface not available')) });
    expect(await captureGuestForThumbnail(forThumbnail(guest))).toEqual({
      ok: false,
      reason: 'display surface not available',
    });
  });

  it('attaches no debugger, so a page somebody else is debugging still photographs', async () => {
    const guest = fakeGuest({ alreadyAttached: true });
    expect((await captureGuestForThumbnail(forThumbnail(guest))).ok).toBe(true);
    expect(guest.attachCount).toBe(0);
    expect(guest.detachCount).toBe(0);
  });
});

describe("reading what a page is showing", () => {
  const forPageRead = (guest: FakeGuest | undefined, deadlineMs?: number) => ({
    ...addressable(guest),
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  });

  it('stays silent about a frame with no page to address', async () => {
    expect(await readGuestPageError(deps(fakeGuest()))).toEqual({ read: false, why: 'unaddressable' });
  });

  it('reads only previews claimed by the guest’s host project', async () => {
    const ownerId = 71_003;
    views.register(ownerId, '/project-a', { send: () => undefined });
    try {
      const url = 'https://preview.example.test/design';
      const guest = fakeGuest({ url, isolated: async () => ({ overlay: { source: 'vite', message: 'Build failed' } }) });
      guest.hostWebContents = { id: ownerId };
      const checked: [string, string][] = [];
      const projectOwnsPage = (cwd: string, candidate: string): boolean => {
        checked.push([cwd, candidate]);
        return cwd === '/project-a' && candidate === url;
      };
      expect(await readGuestPageError({ ...forPageRead(guest), projectOwnsPage })).toEqual({ read: true, reading: { overlay: { source: 'vite', message: 'Build failed' } } });
      expect(checked).toEqual([['/project-a', url], ['/project-a', url]]);
      for (const unclaimed of ['https://unclaimed.example.test/', 'https://unclaimed.localhost/']) {
        const stranger = fakeGuest({ url: unclaimed });
        stranger.hostWebContents = { id: ownerId };
        expect(await readGuestPageError({ ...forPageRead(stranger), projectOwnsPage })).toEqual({ read: false, why: 'unaddressable' });
        expect(stranger.isolatedReads).toBe(0);
      }
    } finally { views.unregister(ownerId); }
  });

  it('answers the page’s own reading', async () => {
    const guest = fakeGuest({
      isolated: () => Promise.resolve({ overlay: { source: 'vite', message: 'Unexpected token', file: 'src/Hero.jsx:2:79' } }),
    });

    expect(await readGuestPageError(forPageRead(guest))).toEqual({
      read: true,
      reading: { overlay: { source: 'vite', message: 'Unexpected token', file: 'src/Hero.jsx:2:79' } },
    });
  });

  it('reports a read that failed rather than calling the page fine (ONL-2297)', async () => {
    // Chromium answers `undefined` for a script that threw in the isolated world.
    const guest = fakeGuest({ isolated: () => Promise.resolve(undefined) });

    expect(await readGuestPageError(forPageRead(guest))).toEqual({ read: false, why: 'failed' });
  });

  it('reports a read the page refused outright', async () => {
    const guest = fakeGuest({ isolatedThrows: 'no renderer' });

    expect(await readGuestPageError(forPageRead(guest))).toEqual({ read: false, why: 'failed' });
  });

  it('reports a read that ran past its deadline', async () => {
    const guest = fakeGuest({ isolated: () => new Promise(() => undefined) });

    expect(await readGuestPageError(forPageRead(guest, 10))).toEqual({ read: false, why: 'timeout' });
  });

  it('never attaches the debugger, which an open DevTools would refuse', async () => {
    const guest = fakeGuest();
    await readGuestPageError(forPageRead(guest));

    expect(guest.attachCount).toBe(0);
    expect(guest.isolatedReads).toBe(1);
  });
});

it('an evaluation that fails says whether the script, the Frame or Onlook is why (ONL-3612)', async () => {
  const evaluating = async (guest: FakeGuest, more: object = {}) => {
    const result = await evaluateInGuest({ ...deps(guest, 1), ...more }, 'document');
    return result.ok ? 'ok' : result.failure;
  };
  const lost = (message: string): Promise<never> => Promise.reject(new Error(message));

  expect(await evaluating(fakeGuest({ respond: async () => ({ exceptionDetails: { text: 'Uncaught' } }) }))).toBe('script_error');
  expect(await evaluating(fakeGuest({ respond: () => lost('Object reference chain is too long') }))).toBe('script_error');
  expect(await evaluating(fakeGuest({ alreadyAttached: true }))).toBe('onlook_failed');
  expect(await evaluating(fakeGuest({ destroyed: true }))).toBe('frame_not_loaded');
  expect(await evaluating(fakeGuest({ url: 'chrome-error://chromewebdata/' }))).toBe('frame_not_loaded');

  const closing = fakeGuest({ respond: () => { closing.destroyed = true; return lost('Target closed'); } });
  expect(await evaluating(closing)).toBe('frame_not_loaded');

  const loading = fakeGuest({ respond: () => { loading.loading = true; return lost('Execution context was destroyed'); } });
  expect(await evaluating(loading, { navigationLoadMs: 1 })).toBe('page_not_responding');
});

it('a page that never answers is told apart from a capture Onlook could not take (ONL-3612)', async () => {
  const hung = fakeGuest({ capture: () => new Promise<never>(() => undefined) });
  expect(await captureGuest({ ...deps(hung, 1), deadlineMs: 1 })).toMatchObject({ ok: false, failure: 'page_not_responding' });
  const broken = fakeGuest({ capture: () => Promise.reject(new Error('UnknownVizError')) });
  expect(await captureGuest(deps(broken, 1))).toMatchObject({ ok: false, failure: 'onlook_failed' });
  const stuck = fakeGuest();
  stuck.executeJavaScriptInIsolatedWorld = () => new Promise<never>(() => undefined);
  expect(await readGuestFrame({ ...deps(stuck, 1), deadlineMs: 1 })).toMatchObject({ ok: false, failure: 'page_not_responding' });
});
