import { describe, expect, it } from 'bun:test';
import type { BrowserNode, CanvasDoc, FrameCaptureResult } from '@studio/events';
import { createOffPageCaptures, OffPageCaptureFailure, offPageCaptureDimensions, offPageCaptureIdentity, withOffPageCapture, type OffPageCaptureSurface } from './off-page-capture.js';

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Value>((resolveValue, rejectValue) => { resolve = resolveValue; reject = rejectValue; });
  return { promise, resolve, reject };
}

const frame: BrowserNode = { id: 'frame', pageId: 'other', kind: 'browser', name: 'Preview', x: 12, y: 20, width: 640, height: 480, order: 0, content: { homeUrl: 'http://localhost:4173/' } };
const doc: CanvasDoc = { schemaVersion: 1, docId: 'canvas', revision: 1, pages: { home: { id: 'home', name: 'Home', order: 0 }, other: { id: 'other', name: 'Preview', order: 1 } }, nodes: { frame } };

function fixture() {
  const calls: string[] = [];
  const surface: OffPageCaptureSurface = {
    load: async () => { calls.push('load'); },
    paint: async () => { calls.push('paint'); },
    capture: async () => { calls.push('capture'); return 'cGl4ZWxz'; },
    dispose: () => { calls.push('dispose'); },
  };
  const owner = new AbortController();
  const captures = createOffPageCaptures();
  const ids: string[] = [];
  const open = (id: string) => { ids.push(id); return surface; };
  return { calls, surface, owner, captures, ids, open, run: () => captures.run('project', owner.signal, open) };
}

describe('fresh off-page capture ownership', () => {
  it('returns fresh pixels and releases its one owned surface', async () => {
    const test = fixture();
    expect(await test.run()).toEqual({ ok: true, source: 'fresh-page', pngBase64: 'cGl4ZWxz' });
    expect(test.calls).toEqual(['load', 'paint', 'capture', 'dispose']);
    expect(test.ids).toHaveLength(1);
  });

  it('reports a stopped server without capturing an error page', async () => {
    const test = fixture();
    test.surface.load = async () => { test.calls.push('load'); throw new Error('net::ERR_CONNECTION_REFUSED'); };
    const result = await test.run();
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('server is running') });
    expect(test.calls).toEqual(['load', 'dispose']);
  });

  it.each(['load', 'paint', 'capture'] as const)('cancels during %s and discards a late result', async step => {
    const test = fixture();
    const began = deferred<void>();
    const pending = deferred<never>();
    test.surface[step] = async () => { test.calls.push(step); began.resolve(); return pending.promise; };
    const result = test.run();
    await began.promise;
    test.owner.abort();
    expect(await result).toMatchObject({ ok: false, reason: expect.stringContaining('CANCELLED') });
    expect(test.calls.at(-1)).toBe('dispose');
    pending.resolve('late pixels' as never);
    await Promise.resolve();
    await Promise.resolve();
    expect(test.calls.filter(call => call === 'dispose')).toHaveLength(1);
    expect(await result).not.toHaveProperty('pngBase64');
  });

  it('does not create a window for a request cancelled before starting', async () => {
    const test = fixture();
    test.owner.abort();
    expect(await test.run()).toMatchObject({ ok: false });
    expect(test.ids).toEqual([]);
  });

  it('disposes a surface cancelled while it is being created without starting its load', async () => {
    const test = fixture();
    const result = await test.captures.run('project', test.owner.signal, id => {
      test.owner.abort();
      return test.open(id);
    });
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('CANCELLED') });
    expect(test.calls).toEqual(['dispose']);
  });

  it('settles a failed surface creation and allows the next capture', async () => {
    const test = fixture();
    const failed = await test.captures.run('project', test.owner.signal, () => { throw new Error('window unavailable'); });
    expect(failed.ok).toBe(false);
    expect(await test.run()).toMatchObject({ ok: true });
  });

  it('releases the queue even if the destroyed page never answers', async () => {
    const test = fixture();
    const began = deferred<void>();
    test.surface.load = async () => { began.resolve(); return new Promise(() => {}); };
    const first = test.run();
    await began.promise;
    const nextOwner = new AbortController();
    const next = fixture();
    const second = test.captures.run('project', nextOwner.signal, next.open);
    test.owner.abort();
    expect(await first).toMatchObject({ ok: false });
    expect(await second).toMatchObject({ ok: true });
    expect(test.ids[0]).not.toBe(next.ids[0]);
  });

  it('cancels a queued request without opening it', async () => {
    const test = fixture();
    const began = deferred<void>();
    test.surface.load = async () => { began.resolve(); return new Promise(() => {}); };
    const first = test.run();
    await began.promise;
    const nextOwner = new AbortController();
    const second = test.captures.run('project', nextOwner.signal, () => { throw new Error('must not open'); });
    nextOwner.abort();
    expect(await second).toMatchObject({ ok: false, reason: expect.stringContaining('CANCELLED') });
    test.owner.abort();
    await first;
  });

  it('times out, destroys the surface and ignores a late load', async () => {
    const test = fixture();
    const pending = deferred<void>();
    test.surface.load = () => pending.promise;
    const result: FrameCaptureResult = await test.captures.run('project', test.owner.signal, test.open, { timeoutMs: 10 });
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('TIMEOUT') });
    pending.resolve();
    await Promise.resolve();
    expect(test.calls).toEqual(['dispose']);
  });

  it('bounds the wait behind a stuck page on its own and opens no window once past it', async () => {
    const test = fixture();
    const began = deferred<void>();
    test.surface.load = async () => { began.resolve(); return new Promise(() => {}); };
    const stuck = test.captures.run('project', test.owner.signal, test.open);
    await began.promise;
    const opened: string[] = [];
    const waiting = Array.from({ length: 10 }, () => test.captures.run('project', new AbortController().signal, id => { opened.push(id); return test.surface; }, { queueWaitMs: 5 }));
    for (const result of await Promise.all(waiting)) expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('FRAME_CAPTURE_BUSY') });
    test.owner.abort();
    await stuck;
    // Each expired request still takes its turn in the queue; the one behind them all proves they have.
    const behind = fixture();
    expect(await test.captures.run('project', new AbortController().signal, behind.open)).toMatchObject({ ok: true });
    expect(opened).toEqual([]);
  });

  it('gives a request that waited its whole rendering deadline', async () => {
    const test = fixture();
    const held = deferred<void>();
    const first = test.captures.run('project', test.owner.signal, () => ({ ...test.surface, load: () => held.promise }));
    const second = test.captures.run('project', new AbortController().signal, test.open, { timeoutMs: 40 });
    setTimeout(() => held.resolve(), 80);
    expect(await first).toMatchObject({ ok: true });
    expect(await second).toMatchObject({ ok: true });
  });

  it('cancels an owned capture when the agent turn is cancelled, and says so', async () => {
    const turn = new AbortController();
    const test = fixture();
    const began = deferred<void>();
    test.surface.load = async () => { began.resolve(); return new Promise(() => {}); };
    const result = withOffPageCapture({ doc, currentPageId: 'home' }, frame.id, () => () => {},
      signal => test.captures.run('project', signal, test.open), turn.signal);
    await began.promise;
    turn.abort();
    expect(await result).toMatchObject({ ok: false, reason: expect.stringContaining('turn was cancelled') });
    expect(test.calls.at(-1)).toBe('dispose');
  });

  it('opens no window for a capture whose turn was already cancelled', async () => {
    const turn = new AbortController();
    turn.abort();
    const test = fixture();
    const result = await withOffPageCapture({ doc, currentPageId: 'home' }, frame.id, () => () => {},
      signal => test.captures.run('project', signal, test.open), turn.signal);
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('turn was cancelled') });
    expect(test.ids).toEqual([]);
  });

  it('names the phase that failed instead of blaming the server every time', async () => {
    const expected = { load: 'server is running', paint: 'finish rendering', capture: 'into an image' } as const;
    for (const step of ['load', 'paint', 'capture'] as const) {
      const test = fixture();
      test.surface[step] = async () => { throw new Error('page unavailable'); };
      expect(await test.run()).toMatchObject({ ok: false, reason: expect.stringContaining(expected[step]) });
    }
  });

  it('passes a named failure through in its own words', async () => {
    const test = fixture();
    test.surface.capture = async () => { throw new OffPageCaptureFailure('onlook_failed', 'The fresh page rendered at a different size.'); };
    expect(await test.run()).toEqual({ ok: false, failure: 'onlook_failed', reason: 'The fresh page rendered at a different size.' });
  });

  it('says a window could not be opened rather than blaming the page', async () => {
    const test = fixture();
    expect(await test.captures.run('project', test.owner.signal, () => { throw new Error('window unavailable'); })).toMatchObject({ ok: false, reason: expect.stringContaining('hidden page') });
  });

  it('handles failure in each rendering phase and cleanup only once', async () => {
    for (const step of ['load', 'paint', 'capture'] as const) {
      const test = fixture();
      test.surface[step] = async () => { throw new Error('page unavailable'); };
      expect(await test.run()).toMatchObject({ ok: false });
      expect(test.calls.filter(call => call === 'dispose')).toHaveLength(1);
      test.owner.abort();
      expect(test.calls.filter(call => call === 'dispose')).toHaveLength(1);
    }
  });
});

it('uses only bounded saved dimensions', () => {
  expect(offPageCaptureDimensions(frame)).toEqual({ width: 640, height: 480 });
  for (const width of [0, -1, NaN, Infinity, 17000]) expect(offPageCaptureDimensions({ ...frame, width })).toBeUndefined();
  expect(offPageCaptureDimensions({ ...frame, width: 10000, height: 10000 })).toBeUndefined();
});

it('invalidates changed Frames and Pages but not unrelated document edits', () => {
  const baseline = { doc, currentPageId: 'home' };
  const identity = offPageCaptureIdentity(baseline, frame.id);
  for (const changed of [
    { doc, currentPageId: 'other' },
    { doc: null, currentPageId: undefined },
    { doc: { ...doc, nodes: {} }, currentPageId: 'home' },
    { doc: { ...doc, nodes: { frame: { ...frame, width: 800 } } }, currentPageId: 'home' },
    { doc: { ...doc, nodes: { frame: { ...frame, content: { homeUrl: 'http://localhost:4174/' } } } }, currentPageId: 'home' },
    { doc: { ...doc, pages: { home: doc.pages['home']! } }, currentPageId: 'home' },
    { doc: { ...doc, pages: { ...doc.pages, other: { ...doc.pages['other']!, name: 'Renamed' } } }, currentPageId: 'home' },
  ]) expect(offPageCaptureIdentity(changed, frame.id)).not.toBe(identity);
  expect(offPageCaptureIdentity({ ...baseline, doc: { ...doc, revision: 2, nodes: { ...doc.nodes, extra: { ...frame, id: 'extra' } } } }, frame.id)).toBe(identity);
});

it('drops a resolved result when its observed owner changes before publication', async () => {
  let changed!: (snapshot: { doc: CanvasDoc | null; currentPageId: string | undefined }) => void;
  let stopped = 0;
  const result = await withOffPageCapture({ doc, currentPageId: 'home' }, frame.id, listener => {
    changed = listener;
    return () => { stopped += 1; };
  }, async () => {
    queueMicrotask(() => changed({ doc, currentPageId: 'other' }));
    return { ok: true, pngBase64: 'stale', source: 'fresh-page' };
  });
  expect(result.ok).toBe(false);
  expect(result).not.toHaveProperty('pngBase64');
  expect(stopped).toBe(1);
});
