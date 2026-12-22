import '../../testing/dom.js';
import { afterEach, expect, jest, test } from 'bun:test';
import type { CanvasShareView, ShareCommand, ShareSnapshot } from '@studio/events';
import { createShareMemory, type ShareMemory, type ShareMemoryKey } from './shareMemory.js';
import {
  createShareController, pollWhileVisible, shareView, SHARE_COPIED_FOR_MS, SHARE_NOTICE_FOR_MS, SHARE_STOP_DEADLINE_MS,
  type ShareController, type ShareRunner,
} from './shareMachine.js';

const KEY: ShareMemoryKey = { docId: 'doc-a', nodeId: 'node-1', session: 'signed-in:1' };
const LINK = { url: 'https://example.test/s/one', publishedRevision: 'r1' };
const LIVE: ShareSnapshot = { phase: 'shared', ...LINK };
const settled = <T>(value: T): Promise<T> => Promise.resolve(value);
const flush = (): Promise<void> => Promise.resolve().then().then().then().then();

interface Sent { command: string; settle(ok: boolean): void }

function harness(remembered?: ShareSnapshot): {
  controller: ShareController; memory: ShareMemory; sent: Sent[]; emit(snapshot: ShareSnapshot, over?: Partial<CanvasShareView>): void;
  open(view: CanvasShareView | null): Promise<void>; requestId(): string; stop(): void;
} {
  const memory = createShareMemory();
  if (remembered !== undefined) memory.confirm(KEY, remembered);
  const sent: Sent[] = [];
  const emitters = new Set<(view: CanvasShareView) => void>();
  const opens: ((view: CanvasShareView | null) => void)[] = [];
  let ids = 0;
  const runner: ShareRunner = {
    requestId: () => `run-${++ids}`,
    open: () => new Promise((resolve) => opens.push(resolve)),
    command: ({ command }) => command === 'close'
      ? settled(true)
      : new Promise((resolve) => sent.push({ command, settle: (ok) => resolve(ok) })),
    onState: (listener) => { emitters.add(listener); return () => { emitters.delete(listener); }; },
    onAgentEvent: () => () => {},
    submitFix: () => settled(true),
  };
  const controller = createShareController({ key: () => KEY, memory, runner, fixPrompt: () => 'fix it', onFixDone: () => {}, onViewChat: () => {} });
  const stop = controller.start();
  return {
    controller, memory, sent, stop,
    requestId: () => controller.getSnapshot().requestId,
    emit(snapshot, over = {}) {
      const view: CanvasShareView = { requestId: controller.getSnapshot().requestId, nodeId: KEY.nodeId, snapshot, outOfDate: false, ...over };
      for (const listener of emitters) listener(view);
    },
    async open(view) {
      opens.shift()?.(view);
      await flush();
    },
  };
}

const pressed = (controller: ShareController, command: ShareCommand | 'copy' | 'resume'): Promise<void> => controller.command(command);

afterEach(() => {
  jest.useRealTimers();
});

test('a mount with nothing remembered resolves before it shows any snapshot', async () => {
  const run = harness();
  expect(run.controller.getSnapshot().phase).toBe('resolving');
  expect(shareView(run.controller.getSnapshot()).snapshot).toBeUndefined();
  await run.open({ requestId: run.requestId(), nodeId: KEY.nodeId, snapshot: { phase: 'not-shared' }, outOfDate: false });
  expect(run.controller.getSnapshot().phase).toBe('settled');
  expect(shareView(run.controller.getSnapshot()).snapshot).toEqual({ phase: 'not-shared' });
  run.stop();
});

test('a remembered live snapshot is the first thing read, and nothing is interactive until the run confirms it', async () => {
  const run = harness(LIVE);
  const first = shareView(run.controller.getSnapshot());
  expect(run.controller.getSnapshot().phase).toBe('remembered');
  expect(first.snapshot).toEqual(LIVE);
  expect(first.interactive).toBe(false);
  await pressed(run.controller, 'copy');
  expect(run.sent).toEqual([]);
  await run.open({ requestId: run.requestId(), nodeId: KEY.nodeId, snapshot: LIVE, outOfDate: false });
  expect(shareView(run.controller.getSnapshot()).interactive).toBe(true);
  run.stop();
});

test('the confirmed snapshot replaces the remembered one, whichever way they disagree', async () => {
  const gone = harness(LIVE);
  gone.emit({ phase: 'taken-down' });
  expect(shareView(gone.controller.getSnapshot()).snapshot).toEqual({ phase: 'taken-down' });
  expect(gone.memory.peek(KEY)).toBeUndefined();
  gone.stop();

  const moderated = harness(LIVE);
  moderated.emit({ phase: 'disabled', reason: 'disabled-by-onlook' });
  expect(shareView(moderated.controller.getSnapshot()).snapshot).toEqual({ phase: 'disabled', reason: 'disabled-by-onlook' });
  moderated.stop();
});

test('a confirmed live snapshot is remembered, and a stop press drops the entry until the next confirmed one', async () => {
  const run = harness();
  run.emit(LIVE);
  expect(run.memory.peek(KEY)).toEqual(LIVE);
  void pressed(run.controller, 'stop');
  expect(run.memory.peek(KEY)).toBeUndefined();
  run.stop();
  expect(run.memory.peek(KEY)).toBeUndefined();
});

test('a snapshot that arrives for a superseded run is discarded', async () => {
  const run = harness();
  run.emit(LIVE);
  void pressed(run.controller, 'update');
  run.sent.shift()!.settle(false);
  await flush();
  expect(run.controller.getSnapshot().phase).toBe('superseded');
  const superseded = run.controller.getSnapshot();
  const view: CanvasShareView = { requestId: superseded.requestId, nodeId: KEY.nodeId, snapshot: { phase: 'not-shared' }, outOfDate: false };
  run.emit(view.snapshot, { requestId: superseded.requestId });
  expect(run.controller.getSnapshot()).toBe(superseded);
  run.stop();
});

test('a copy the run confirms reads as copied for its own duration, then stops', async () => {
  jest.useFakeTimers();
  const run = harness();
  run.emit(LIVE);
  void pressed(run.controller, 'copy');
  run.sent.shift()!.settle(true);
  await flush();
  expect(shareView(run.controller.getSnapshot()).copied).toBe(true);
  jest.advanceTimersByTime(SHARE_COPIED_FOR_MS - 1);
  expect(shareView(run.controller.getSnapshot()).copied).toBe(true);
  jest.advanceTimersByTime(1);
  expect(shareView(run.controller.getSnapshot()).copied).toBe(false);
  run.stop();
});

test('a page change already observed survives the next snapshot for the same published revision', async () => {
  const run = harness();
  run.emit(LIVE);
  void run.controller.refresh();
  run.sent.shift()!.settle(true);
  await flush();
  expect(shareView(run.controller.getSnapshot()).outOfDate).toBe(true);
  run.emit({ phase: 'shared', ...LINK });
  expect(shareView(run.controller.getSnapshot()).outOfDate).toBe(true);
  run.emit({ phase: 'shared', url: LINK.url, publishedRevision: 'r2' });
  expect(shareView(run.controller.getSnapshot()).outOfDate).toBe(false);
  run.stop();
});

test('a poll that finds no change leaves the state untouched', async () => {
  const run = harness();
  run.emit(LIVE);
  const before = run.controller.getSnapshot();
  void run.controller.refresh();
  run.sent.shift()!.settle(false);
  await flush();
  expect(run.controller.getSnapshot()).toBe(before);
  run.stop();
});

test('a review carrying no findings submits no fix', async () => {
  const run = harness();
  run.emit({ phase: 'needs-review', findings: [] });
  run.controller.fix();
  expect(run.controller.getSnapshot().fix.phase).toBe('idle');
  run.emit({ phase: 'needs-review', findings: ['credential-like'] });
  run.controller.fix();
  expect(run.controller.getSnapshot().fix.phase).toBe('submitting');
  run.stop();
});

test('a stop press hides the link and reads off before any outcome arrives', async () => {
  const run = harness();
  run.emit(LIVE);
  void pressed(run.controller, 'stop');
  const view = shareView(run.controller.getSnapshot());
  expect(run.controller.getSnapshot().phase).toBe('stopping');
  expect(view.snapshot).toBeUndefined();
  expect(view.stopping).toBe(true);
  run.stop();
});

test('a takedown the provider confirms leaves the link gone and says nothing further', async () => {
  const run = harness();
  run.emit(LIVE);
  void pressed(run.controller, 'stop');
  run.emit({ phase: 'taking-down' });
  expect(run.controller.getSnapshot().phase).toBe('stopping');
  expect(shareView(run.controller.getSnapshot()).snapshot).toBeUndefined();
  run.emit({ phase: 'taken-down' });
  const view = shareView(run.controller.getSnapshot());
  expect(view.snapshot).toEqual({ phase: 'taken-down' });
  expect(view.notice).toBeNull();
  run.stop();
});

test('a moderated Sample ends the takedown with its own reason and no notice', async () => {
  const run = harness();
  run.emit(LIVE);
  void pressed(run.controller, 'stop');
  run.emit({ phase: 'disabled', reason: 'disabled-by-onlook' });
  const view = shareView(run.controller.getSnapshot());
  expect(view.snapshot).toEqual({ phase: 'disabled', reason: 'disabled-by-onlook' });
  expect(view.notice).toBeNull();
  run.stop();
});

test('every takedown that leaves the link live brings the card back and says so', async () => {
  for (const outcome of [{ ...LIVE, issue: 'stop' } as const, LIVE, { phase: 'failed', issue: 'stop' } as const]) {
    const run = harness();
    run.emit(LIVE);
    void pressed(run.controller, 'stop');
    run.emit(outcome);
    const view = shareView(run.controller.getSnapshot());
    expect(view.snapshot).toEqual(outcome);
    expect(view.notice).toBe('still-shared');
    run.stop();
  }
});

test('a takedown the run refuses, and one it accepts without another snapshot, both leave the link live', async () => {
  for (const ok of [false, true]) {
    const run = harness();
    run.emit(LIVE);
    void pressed(run.controller, 'stop');
    run.sent.shift()!.settle(ok);
    await flush();
    const view = shareView(run.controller.getSnapshot());
    expect(view.snapshot).toEqual(LIVE);
    expect(view.notice).toBe('still-shared');
    expect(run.controller.getSnapshot().phase).toBe('settled');
    run.stop();
  }
});

test('a takedown that never answers reverts at its deadline to the last confirmed snapshot', async () => {
  jest.useFakeTimers();
  const run = harness();
  run.emit(LIVE);
  void pressed(run.controller, 'stop');
  jest.advanceTimersByTime(SHARE_STOP_DEADLINE_MS - 1);
  expect(run.controller.getSnapshot().phase).toBe('stopping');
  jest.advanceTimersByTime(1);
  const view = shareView(run.controller.getSnapshot());
  expect(view.snapshot).toEqual(LIVE);
  expect(view.notice).toBe('still-shared');
  run.stop();
});

test('the still-shared notice clears on its own', async () => {
  jest.useFakeTimers();
  const run = harness();
  run.emit(LIVE);
  void pressed(run.controller, 'stop');
  run.emit(LIVE);
  expect(shareView(run.controller.getSnapshot()).notice).toBe('still-shared');
  jest.advanceTimersByTime(SHARE_NOTICE_FOR_MS - 1);
  expect(shareView(run.controller.getSnapshot()).notice).toBe('still-shared');
  jest.advanceTimersByTime(1);
  expect(shareView(run.controller.getSnapshot()).notice).toBeNull();
  run.stop();
});

test('a press back on during the unconfirmed window shows the link again while the takedown runs', async () => {
  const run = harness();
  run.emit(LIVE);
  void pressed(run.controller, 'stop');
  await pressed(run.controller, 'resume');
  const view = shareView(run.controller.getSnapshot());
  expect(run.controller.getSnapshot().phase).toBe('stopping');
  expect(view.snapshot).toEqual(LIVE);
  expect(run.sent.map((call) => call.command)).toEqual(['stop']);
  run.stop();
});

test('a held press back on issues nothing when the link turns out to be live', async () => {
  const run = harness();
  run.emit(LIVE);
  void pressed(run.controller, 'stop');
  await pressed(run.controller, 'resume');
  run.emit(LIVE);
  const view = shareView(run.controller.getSnapshot());
  expect(view.snapshot).toEqual(LIVE);
  expect(view.notice).toBeNull();
  expect(run.sent.map((call) => call.command)).toEqual(['stop']);
  run.stop();
});

test('a held press back on shares again exactly once when the takedown took', async () => {
  const run = harness();
  run.emit(LIVE);
  void pressed(run.controller, 'stop');
  await pressed(run.controller, 'resume');
  run.emit({ phase: 'taken-down' });
  expect(run.sent.map((call) => call.command)).toEqual(['stop', 'share-again']);
  run.sent.at(-1)!.settle(true);
  await flush();
  expect(run.sent.map((call) => call.command)).toEqual(['stop', 'share-again']);
  run.stop();
});

test('a retirement during the unconfirmed window remembers nothing of the optimistic state', async () => {
  const run = harness();
  run.emit(LIVE);
  const first = run.requestId();
  void pressed(run.controller, 'stop');
  run.emit({ phase: 'not-shared' }, { retired: true });
  expect(run.memory.peek(KEY)).toBeUndefined();
  expect(run.controller.getSnapshot().phase).toBe('superseded');
  run.controller.reopen();
  expect(run.controller.getSnapshot().phase).toBe('resolving');
  expect(run.requestId()).not.toBe(first);
  expect(run.memory.peek(KEY)).toBeUndefined();
  run.stop();
});

test('a poll waits for its panel to be on screen and stops again when it leaves', () => {
  jest.useFakeTimers();
  const own = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
  let visibility = 'hidden';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  let reads = 0;
  const stop = pollWhileVisible(() => { reads += 1; }, 1_000);
  try {
    jest.advanceTimersByTime(5_000);
    expect(reads).toBe(0);
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(reads).toBe(1);
    jest.advanceTimersByTime(2_000);
    expect(reads).toBe(3);
    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    jest.advanceTimersByTime(5_000);
    expect(reads).toBe(3);
  } finally {
    stop();
    if (own) Object.defineProperty(Document.prototype, 'visibilityState', own);
  }
  visibility = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  jest.advanceTimersByTime(5_000);
  expect(reads).toBe(3);
});
