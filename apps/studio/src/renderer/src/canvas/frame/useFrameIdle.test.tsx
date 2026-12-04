import { afterEach, expect, it, spyOn } from 'bun:test';
import { act, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { FrameIdleChanged, FrameIdleRequest, FrameIdleResult, StudioBridge } from '@studio/events';
import { takeComplaints } from '../../testing/dom.js';
import { useCameraMotion } from '../cameraMotion.js';
import { useFrameIdle } from './useFrameIdle.js';
import { PAINT_WAIT_MS } from './idlePicture.js';
import type { FrameLoadPhase } from './frameLoad.js';

let root: Root | undefined;
let container: HTMLElement | undefined;
const originalBridge = window.studio;
const restorers: (() => void)[] = [];

async function fireTimers(timers: Map<number, () => void>): Promise<void> {
  await act(async () => {
    const callbacks = [...timers.values()];
    timers.clear();
    for (const callback of callbacks) callback();
  });
}

it('makes zero periodic activity requests over a minute with paused, awake and refused Frames', async () => {
  let now = 0;
  let sequence = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const set = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay = 0) => {
    const handle = ++sequence;
    timers.set(handle, { at: now + delay, callback });
    return handle;
  }) as typeof setTimeout);
  const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(((handle: number) => { timers.delete(handle); }) as typeof clearTimeout);
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  restorers.push(() => { set.mockRestore(); clear.mockRestore(); clock.mockRestore(); });
  const requests: FrameIdleRequest[] = [];
  const listeners = new Set<(state: FrameIdleChanged) => void>();
  window.studio = {
    frameIdle: async (request: FrameIdleRequest): Promise<FrameIdleResult> => {
      requests.push(request);
      if (request.webContentsId === 5) throw new Error('refused');
      return request.webContentsId === 1 || request.webContentsId === 3
        ? { paused: true, thumbnail: 'still', pictureRevision: 1 }
        : { paused: false };
    },
    onFrameIdleChanged: (listener: (state: FrameIdleChanged) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  } as unknown as StudioBridge;
  const refs = Array.from({ length: 5 }, (_value, index) => ({
    current: Object.assign(document.createElement('div'), { getWebContentsId: () => index + 1 }),
  })) as unknown as RefObject<Electron.WebviewTag | null>[];
  function Surface({ index }: { index: number }) {
    const { picture } = useFrameIdle(refs[index]!, { idle: index === 0 || index === 1 || index === 4, instance: 0, hasGuest: true });
    return <span>{picture ?? 'live'}</span>;
  }
  const advance = async (until: number): Promise<void> => {
    for (let steps = 0; steps < 1000; steps += 1) {
      const next = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((left, right) => left[1].at - right[1].at)[0];
      if (!next) { now = until; return; }
      now = next[1].at;
      timers.delete(next[0]);
      await act(async () => { next[1].callback(); });
    }
    throw new Error('Frame scheduled unbounded work');
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<>{refs.map((_ref, index) => <Surface key={index} index={index} />)}</>); });
  await advance(750);
  expect(requests.map(request => request.webContentsId).sort()).toEqual([1, 2, 3, 4, 5]);
  const before = requests.length;
  await advance(now + 60_000);
  expect(requests.length - before).toBe(0);
  expect(timers.size).toBe(0);
  expect(listeners.size).toBe(5);
  expect(container.textContent).toBe('stilllivestilllivelive');
  await act(async () => { root!.unmount(); });
  root = undefined;
  expect(listeners.size).toBe(0);
});

it('applies pushed pause and wake states and ignores stale replies, guests and cancelled subscriptions', async () => {
  const requests: FrameIdleRequest[] = [];
  const listeners = new Set<(state: FrameIdleChanged) => void>();
  const replies: ((result: FrameIdleResult) => void)[] = [];
  window.studio = {
    frameIdle: (request: FrameIdleRequest) => {
      requests.push(request);
      return new Promise<FrameIdleResult>(resolve => { replies.push(resolve); });
    },
    framePicture: async () => true,
    onFrameIdleChanged: (listener: (state: FrameIdleChanged) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  } as unknown as StudioBridge;
  const guest = Object.assign(document.createElement('div'), { getWebContentsId: () => 21 });
  const ref = { current: guest } as unknown as RefObject<Electron.WebviewTag | null>;
  function Surface({ instance }: { instance: number }) {
    const { picture } = useFrameIdle(ref, { idle: false, instance, hasGuest: true });
    return <span>{picture ?? 'live'}</span>;
  }
  const push = async (state: FrameIdleChanged): Promise<void> => {
    await act(async () => { for (const listener of listeners) listener(state); });
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<Surface instance={0} />); });
  const requestId = requests[0]!.requestId!;
  await push({ webContentsId: 22, requestId, paused: true, thumbnail: 'wrong guest' });
  expect(container.textContent).toBe('live');
  await push({ webContentsId: 21, requestId, paused: true, thumbnail: 'pushed still', pictureRevision: 1 });
  expect(container.textContent).toBe('pushed still');
  await act(async () => { replies[0]!({ paused: false }); });
  expect(container.textContent).toBe('pushed still');
  await push({ webContentsId: 21, requestId, paused: false });
  expect(container.textContent).toBe('live');
  const stale = [...listeners][0]!;
  await act(async () => { root!.render(<Surface instance={1} />); });
  await push({ webContentsId: 21, requestId, paused: true, thumbnail: 'old request' });
  expect(container.textContent).toBe('live');
  await act(async () => { stale({ webContentsId: 21, requestId, paused: true, thumbnail: 'cancelled' }); });
  expect(container.textContent).toBe('live');
  expect(requests).toHaveLength(2);
  await act(async () => { root!.unmount(); });
  root = undefined;
  expect(listeners.size).toBe(0);
  await act(async () => { replies[1]!({ paused: true, thumbnail: 'unmounted' }); });
});

for (const cancellation of ['motion', 'guest'] as const) {
  it(`does not acknowledge an idle reply superseded by ${cancellation}`, async () => {
    const requests: FrameIdleRequest[] = [];
    let finish: (result: FrameIdleResult) => void = () => {};
    const first = new Promise<FrameIdleResult>(resolve => { finish = resolve; });
    window.studio = { frameIdle: async (request: FrameIdleRequest) => {
      requests.push(request);
      return requests.length === 1 ? first : { paused: true, pictureRevision: 2, thumbnail: 'current picture' };
    } } as unknown as StudioBridge;
    const guest = Object.assign(document.createElement('div'), { getWebContentsId: () => 17 });
    const ref = { current: guest } as unknown as RefObject<Electron.WebviewTag | null>;
    function Surface({ instance = 0 }: { instance?: number }) {
      const { picture } = useFrameIdle(ref, { idle: false, instance, hasGuest: true });
      return <span>{picture ?? 'live'}</span>;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => { root!.render(<Surface />); });
    if (cancellation === 'guest') {
      await act(async () => { root!.render(<Surface instance={1} />); });
    } else {
      await act(async () => { useCameraMotion.setState({ moving: true }); });
      await act(async () => { useCameraMotion.setState({ moving: false }); });
    }
    expect(container.textContent).toBe('current picture');
    await act(async () => { finish({ paused: true, pictureRevision: 1, thumbnail: 'stale picture' }); });
    expect(container.textContent).toBe('current picture');
    await act(async () => { useCameraMotion.setState({ moving: true }); });
    expect(requests.at(-1)?.pictureRevision).toBe(2);
  });
}

it('acknowledges only the picture still held by this guest and ignores unchanged motion', async () => {
  const requests: FrameIdleRequest[] = [];
  window.studio = { frameIdle: async (request: FrameIdleRequest) => {
    requests.push(request);
    return { paused: true, pictureRevision: 1, ...(request.pictureRevision === 1 ? {} : { thumbnail: 'snapshot' }) };
  } } as unknown as StudioBridge;
  const guest = Object.assign(document.createElement('div'), { getWebContentsId: () => 17 });
  const ref = { current: guest } as unknown as RefObject<Electron.WebviewTag | null>;
  let failed: (() => void) | undefined;
  function Surface({ instance = 0 }: { instance?: number }) {
    const { picture, pictureFailed } = useFrameIdle(ref, { idle: false, instance, hasGuest: true });
    failed = pictureFailed;
    return <span>{picture ?? 'live'}</span>;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<Surface />); });
  expect(requests.at(-1)?.pictureRevision).toBe(0);
  expect(container.textContent).toBe('snapshot');
  const count = requests.length;
  await act(async () => { useCameraMotion.setState({ moving: false }); });
  expect(requests).toHaveLength(count);
  await act(async () => { useCameraMotion.setState({ moving: true }); });
  await act(async () => { useCameraMotion.setState({ moving: false }); });
  expect(requests.slice(count).map(request => request.pictureRevision)).toEqual([1, 1]);
  expect(container.textContent).toBe('snapshot');
  await act(async () => { root!.render(<Surface instance={1} />); });
  expect(requests.at(-1)?.pictureRevision).toBe(0);
  expect(container.textContent).toBe('snapshot');
  await act(async () => { failed?.(); });
  await act(async () => { useCameraMotion.setState({ moving: true }); });
  expect(requests.at(-1)?.pictureRevision).toBe(0);
});

it('keeps the last still until the replacement load is ready and painted', async () => {
  let paused = true;
  let paintReads = 0;
  window.studio = {
    frameIdle: async () => paused ? { paused: true, thumbnail: 'last picture' } : { paused: false },
    framePicture: async () => { paintReads += 1; return true; },
  } as unknown as StudioBridge;
  const guest = Object.assign(document.createElement('div'), { getWebContentsId: () => 21 });
  const ref = { current: guest } as unknown as RefObject<Electron.WebviewTag | null>;
  function Surface({ phase, instance }: { phase: FrameLoadPhase; instance: number }) {
    const { picture } = useFrameIdle(ref, { idle: false, instance, hasGuest: true, pictureKey: 'page', loadPhase: phase });
    return <span>{picture ?? 'live'}</span>;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<Surface phase="ready" instance={0} />); });
  expect(container.textContent).toBe('last picture');
  paused = false;
  for (const phase of ['starting', 'loading'] as const) {
    await act(async () => { root!.render(<Surface phase={phase} instance={1} />); });
    expect(container.textContent).toBe('last picture');
    expect(paintReads).toBe(0);
  }
  await act(async () => { root!.render(<Surface phase="ready" instance={1} />); });
  expect(paintReads).toBe(1);
  expect(container.textContent).toBe('live');
});

it('ignores paint replies after another navigation or a cancelled guest', async () => {
  let paused = true;
  const paints: ((value: true) => void)[] = [];
  window.studio = {
    frameIdle: async () => paused ? { paused: true, thumbnail: 'last picture' } : { paused: false },
    framePicture: () => new Promise<true>(resolve => { paints.push(resolve); }),
  } as unknown as StudioBridge;
  const guest = Object.assign(document.createElement('div'), { getWebContentsId: () => 21 });
  const ref = { current: guest } as unknown as RefObject<Electron.WebviewTag | null>;
  function Surface({ phase, instance, hasGuest = true }: { phase: FrameLoadPhase; instance: number; hasGuest?: boolean }) {
    const { picture } = useFrameIdle(ref, { idle: false, instance, hasGuest, pictureKey: 'page', loadPhase: phase });
    return <span>{picture ?? 'live'}</span>;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<Surface phase="ready" instance={0} />); });
  paused = false;
  await act(async () => { root!.render(<Surface phase="ready" instance={1} />); });
  expect(paints.length).toBe(1);
  await act(async () => { root!.render(<Surface phase="loading" instance={1} />); });
  await act(async () => { paints[0]!(true); });
  expect(container.textContent).toBe('last picture');
  await act(async () => { root!.render(<Surface phase="ready" instance={2} />); });
  expect(paints.length).toBe(2);
  ref.current = null;
  await act(async () => { root!.render(<Surface phase="starting" instance={3} hasGuest={false} />); });
  await act(async () => { paints[1]!(true); });
  expect(container.textContent).toBe('last picture');
});

it('takes a picture down when the browser cannot draw it, so the page under it is reachable', async () => {
  window.studio = {
    frameIdle: async () => ({ paused: true, thumbnail: 'last picture' }),
  } as unknown as StudioBridge;
  const guest = Object.assign(document.createElement('div'), { getWebContentsId: () => 21 });
  const ref = { current: guest } as unknown as RefObject<Electron.WebviewTag | null>;
  let failed: (() => void) | undefined;
  function Surface() {
    const { picture, pictureFailed } = useFrameIdle(ref, { idle: false, instance: 0, hasGuest: true, pictureKey: 'page' });
    failed = pictureFailed;
    return <span>{picture ?? 'live'}</span>;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<Surface />); });
  expect(container.textContent).toBe('last picture');
  await act(async () => { failed?.(); });
  expect(container.textContent).toBe('live');
});

it('gives a woken picture up when its replacement load never settles', async () => {
  const timers = new Map<number, () => void>();
  const delays: number[] = [];
  let sequence = 0;
  let now = 5_000;
  const set = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms?: number) => {
    const handle = ++sequence;
    timers.set(handle, callback);
    delays.push(ms ?? 0);
    return handle;
  }) as unknown as typeof setTimeout);
  const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(((handle: number) => { timers.delete(handle); }) as typeof clearTimeout);
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  restorers.push(() => { set.mockRestore(); clear.mockRestore(); clock.mockRestore(); });
  let paused = true;
  let paintReads = 0;
  window.studio = {
    frameIdle: async (): Promise<FrameIdleResult> => paused ? { paused: true, thumbnail: 'last picture' } : { paused: false },
    framePicture: async () => { paintReads += 1; return true; },
  } as unknown as StudioBridge;
  const guest = Object.assign(document.createElement('div'), { getWebContentsId: () => 21 });
  const ref = { current: guest } as unknown as RefObject<Electron.WebviewTag | null>;
  function Surface({ phase, instance }: { phase: FrameLoadPhase; instance: number }) {
    const { picture } = useFrameIdle(ref, { idle: false, instance, hasGuest: true, pictureKey: 'page', loadPhase: phase });
    return <span>{picture ?? 'live'}</span>;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<Surface phase="ready" instance={0} />); });
  expect(container.textContent).toBe('last picture');
  paused = false;
  delays.length = 0;
  await act(async () => { root!.render(<Surface phase="loading" instance={1} />); });
  expect(container.textContent).toBe('last picture');
  expect(paintReads).toBe(0);
  // The wait itself is the next look, so a pending load costs one scheduled check rather than a poll.
  expect(delays).toEqual([PAINT_WAIT_MS]);
  now += PAINT_WAIT_MS - 1;
  await fireTimers(timers);
  expect(container.textContent).toBe('last picture');
  expect(delays.at(-1)).toBe(1);
  now += 1;
  await fireTimers(timers);
  expect(container.textContent).toBe('live');
  expect(paintReads).toBe(0);
});

it('keeps a picture down when its decode fails while the paint check is still out', async () => {
  let paused = true;
  let paint: ((answer: true) => void) | undefined;
  window.studio = {
    frameIdle: async (): Promise<FrameIdleResult> => paused ? { paused: true, thumbnail: 'last picture' } : { paused: false },
    framePicture: () => new Promise<true>(resolve => { paint = resolve; }),
  } as unknown as StudioBridge;
  const guest = Object.assign(document.createElement('div'), { getWebContentsId: () => 21 });
  const ref = { current: guest } as unknown as RefObject<Electron.WebviewTag | null>;
  let failed: (() => void) | undefined;
  function Surface({ instance }: { instance: number }) {
    const { picture, pictureFailed } = useFrameIdle(ref, { idle: false, instance, hasGuest: true, pictureKey: 'page' });
    failed = pictureFailed;
    return <span>{picture ?? 'live'}</span>;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<Surface instance={0} />); });
  expect(container.textContent).toBe('last picture');
  paused = false;
  await act(async () => { root!.render(<Surface instance={1} />); });
  await act(async () => { failed?.(); });
  expect(container.textContent).toBe('live');
  await act(async () => { paint?.(true); });
  expect(container.textContent).toBe('live');
});

for (const [answer, framePicture] of [
  ['answers nothing', async () => null],
  ['refuses', () => Promise.reject(new Error('refused'))],
] as const) it(`gives a woken picture up when the paint check ${answer} until the wait runs out`, async () => {
  const timers = new Map<number, () => void>();
  let sequence = 0;
  let now = 5_000;
  const set = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
    const handle = ++sequence;
    timers.set(handle, callback);
    return handle;
  }) as unknown as typeof setTimeout);
  const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(((handle: number) => { timers.delete(handle); }) as typeof clearTimeout);
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  restorers.push(() => { set.mockRestore(); clear.mockRestore(); clock.mockRestore(); });
  let paused = true;
  window.studio = {
    frameIdle: async (): Promise<FrameIdleResult> => paused ? { paused: true, thumbnail: 'snapshot' } : { paused: false },
    framePicture,
  } as unknown as StudioBridge;
  const guest = Object.assign(document.createElement('div'), { getWebContentsId: () => 21 });
  const ref = { current: guest } as unknown as RefObject<Electron.WebviewTag | null>;
  function Surface() {
    const { picture } = useFrameIdle(ref, { idle: true, instance: 0, hasGuest: true });
    return <span>{picture ?? 'live'}</span>;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<Surface />); });
  const settle = async (): Promise<void> => {
    await act(async () => { useCameraMotion.setState({ moving: true }); });
    await act(async () => { useCameraMotion.setState({ moving: false }); });
    await fireTimers(timers);
  };
  await settle();
  expect(container.textContent).toBe('snapshot');
  paused = false;
  await settle();
  expect(container.textContent).toBe('snapshot');
  now += PAINT_WAIT_MS - 1;
  await fireTimers(timers);
  expect(container.textContent).toBe('snapshot');
  now += 1;
  await fireTimers(timers);
  expect(container.textContent).toBe('live');
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  container?.remove();
  container = undefined;
  for (const restore of restorers.splice(0)) restore();
  window.studio = originalBridge;
  useCameraMotion.setState({ moving: false });
  expect(takeComplaints()).toEqual([]);
});

it('holds the thumbnail through pan and zoom, cancels pending pause and wakes only after settle', async () => {
  const requests: FrameIdleRequest[] = [];
  const timers = new Map<number, () => void>();
  let sequence = 0;
  const set = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
    const handle = ++sequence;
    timers.set(handle, callback);
    return handle;
  }) as typeof setTimeout);
  const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(((handle: number) => { timers.delete(handle); }) as typeof clearTimeout);
  restorers.push(() => { set.mockRestore(); clear.mockRestore(); });
  window.studio = { frameIdle: async (request: FrameIdleRequest): Promise<FrameIdleResult> => {
    requests.push(request);
    return { paused: request.idle, ...(request.idle ? { thumbnail: 'snapshot' } : {}) };
  } } as StudioBridge;
  const guest = Object.assign(document.createElement('div'), { getWebContentsId: () => 17 });
  const ref = { current: guest } as unknown as RefObject<Electron.WebviewTag | null>;
  function Surface({ idle, instance = 0 }: { idle: boolean; instance?: number }) {
    const { picture } = useFrameIdle(ref, { idle, instance, hasGuest: true });
    return <span>{picture ?? 'live'}</span>;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<Surface idle />); });
  expect(requests).toEqual([]);
  await act(async () => { useCameraMotion.setState({ moving: true }); });
  expect(timers.size).toBe(0);
  expect(requests.at(-1)).toEqual({ webContentsId: 17, requestId: expect.any(Number), idle: true, moving: true, seen: true, pictureRevision: 0 });
  expect(container.textContent).toBe('live');
  await act(async () => { useCameraMotion.setState({ moving: false }); });
  await fireTimers(timers);
  expect(container.textContent).toBe('snapshot');
  await act(async () => { root!.render(<Surface idle instance={1} />); });
  expect(container.textContent).toBe('live');
  await fireTimers(timers);
  expect(container.textContent).toBe('snapshot');
  await act(async () => { useCameraMotion.setState({ moving: true }); root!.render(<Surface idle={false} instance={1} />); });
  expect(container.textContent).toBe('snapshot');
  await act(async () => { useCameraMotion.setState({ moving: false }); });
  expect(container.textContent).toBe('live');
  expect(requests.at(-1)).toEqual({ webContentsId: 17, requestId: expect.any(Number), idle: false, moving: false, seen: true, pictureRevision: 0 });
});

it('retries a picture waiting on paint at its own pace, not the idle delay', async () => {
  const delays: number[] = [];
  const timers = new Map<number, () => void>();
  let sequence = 0;
  const set = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms?: number) => {
    const handle = ++sequence;
    timers.set(handle, callback);
    delays.push(ms ?? 0);
    return handle;
  }) as unknown as typeof setTimeout);
  const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(((handle: number) => { timers.delete(handle); }) as typeof clearTimeout);
  restorers.push(() => { set.mockRestore(); clear.mockRestore(); });
  let pauses = true;
  window.studio = {
    frameIdle: async (): Promise<FrameIdleResult> => pauses ? { paused: true, thumbnail: 'snapshot' } : { paused: false },
    framePicture: async () => null,
  } as unknown as StudioBridge;
  const guest = Object.assign(document.createElement('div'), { getWebContentsId: () => 21 });
  const ref = { current: guest } as unknown as RefObject<Electron.WebviewTag | null>;
  function Surface() {
    const { picture } = useFrameIdle(ref, { idle: true, instance: 0, hasGuest: true });
    return <span>{picture ?? 'live'}</span>;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<Surface />); });
  const settle = async (): Promise<void> => {
    await act(async () => { useCameraMotion.setState({ moving: true }); });
    await act(async () => { useCameraMotion.setState({ moving: false }); });
    await fireTimers(timers);
  };
  await settle();
  expect(container.textContent).toBe('snapshot');
  pauses = false;
  delays.length = 0;
  await settle();
  expect(container.textContent).toBe('snapshot');
  expect(delays.at(-1)).toBe(250);
});
