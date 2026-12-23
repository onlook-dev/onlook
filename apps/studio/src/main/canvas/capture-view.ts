import { createHash } from 'node:crypto';
import type { NativeImage, WebContents } from 'electron';
import {
  IPC_EMIT,
  IPC_SEND,
  paintsWhole,
  repeatedRowsShift,
  type CaptureGeometry,
  type CaptureViewAnswer,
  type CaptureViewRequest,
  type FrameCaptureStep,
  type NotWholeWhy,
} from '@studio/events';
import { onView } from '../ipc/bridge.js';
import { tabDrawingFacts, type NotDrawingWhy } from './not-drawing.js';

const CHECK_LIMIT_MS = 2_500;
const STEP_LIMIT_MS = 1_000;
const PAINT_LIMIT_MS = 400;
export const PAINT_RETRY_MS = 17;
export const MOVED_SHOOT_LIMIT_MS = 1_000;
export const HIDDEN_SHOOT_LIMIT_MS = 1_000;

export interface RevealFacts {
  viewMoved: boolean;
  /** Excludes `captureMs`, the time inside the capture attempts. */
  revealMs: number;
  captureMs?: number;
  stalledStep?: FrameCaptureStep;
  geometry: CaptureGeometry | null;
  /** From the moved camera's answer to the last capture, and how many captures that took. */
  paintMs?: number;
  attempts?: number;
  /** Captures under the moved view that threw because the compositor had not drawn it yet (ONL-3431). */
  undrawnAttempts?: number;
  restore?: 'restored' | 'kept' | 'silent';
  notDrawing?: NotDrawingWhy;
  /** How long the still picture covered the tab; 0 when none was held. */
  freezeMs?: number;
  moveAnsweredLate?: boolean;
  /** How long the capture waited for a Frame still mounting to report its page (ONL-3503). */
  pageWaitMs?: number;
}

export type RevealRefusal =
  | { kind: 'busy' }
  | { kind: 'late' }
  | { kind: 'stalled' }
  | { kind: 'not-whole'; why: NotWholeWhy | 'hidden-tab' }
  | { kind: 'not-drawing' };

/** `failed`: the tab is shown and Studio could not hold it still, so the view must not move. */
export type TabFreeze = { state: 'held'; lift(): void } | { state: 'not-shown' } | { state: 'failed' };

/** One tab renderer, the one that draws the frame's canvas. */
export interface CaptureViewPort {
  id: number;
  ask(request: CaptureViewRequest, limitMs: number): Promise<CaptureViewAnswer | null>;
  /** Holds the tab's last picture over it. */
  freeze(): Promise<TabFreeze>;
  /** Runs a hidden tab's lifecycle once before a capture. */
  warm(): Promise<void>;
  /** Main's answer, not the renderer's: whether a view the renderer reports hidden is still drawn (ONL-3479). */
  drawsHidden(): boolean;
}

export interface CaptureViewDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export type Judged = 'whole' | 'short' | 'final';

export interface CaptureViewOutcome<T> {
  value?: T;
  refusal?: RevealRefusal;
}

const STALLED = Symbol('stalled');

/** The compositor has no frame yet for a view that just moved; a later frame usually has one (ONL-3431). */
function isUndrawnSurface(error: unknown): boolean {
  return error instanceof Error && error.message.includes('UnknownVizError');
}

/** Doubles from one frame, so a compositor that never draws costs a handful of captures, not one per frame (ONL-3431). */
export function undrawnRetryMs(undrawnSoFar: number): number {
  return PAINT_RETRY_MS * 2 ** Math.max(0, undrawnSoFar - 1);
}

const tails = new Map<number, Promise<void>>();
let nextRequestId = 0;

/** FIFO per tab: no capture runs under another's moved camera. */
export async function withCaptureQueue<T>(id: number | undefined, run: () => Promise<T>): Promise<T> {
  if (id === undefined) return run();
  const ahead = tails.get(id) ?? Promise.resolve();
  let release = (): void => {};
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const tail = ahead.then(() => mine);
  tails.set(id, tail);
  void tail.then(() => { if (tails.get(id) === tail) tails.delete(id); });
  await ahead;
  try {
    return await run();
  } finally {
    release();
  }
}

export async function withCaptureView<T>(
  port: CaptureViewPort | undefined,
  frameId: string,
  shoot: () => Promise<T>,
  judge: (value: T) => Judged,
  deps: CaptureViewDeps,
  facts?: RevealFacts,
): Promise<CaptureViewOutcome<T>> {
  return withCaptureQueue(port?.id, () => captureQueuedView(port, frameId, shoot, judge, deps, facts));
}

export async function captureQueuedView<T>(
  port: CaptureViewPort | undefined,
  frameId: string,
  shoot: () => Promise<T>,
  judge: (value: T) => Judged,
  deps: CaptureViewDeps,
  facts?: RevealFacts,
): Promise<CaptureViewOutcome<T>> {
  const timed = async (): Promise<T> => {
    const started = deps.now();
    try {
      return await shoot();
    } finally {
      if (facts) facts.captureMs = (facts.captureMs ?? 0) + deps.now() - started;
    }
  };
  if (port === undefined) return { value: await timed() };
  const began = deps.now();
  const capturedBefore = facts?.captureMs ?? 0;
  nextRequestId += 1;
  const requestId = nextRequestId;
  let sentMove = false;
  let unfreeze: (() => void) | undefined;
  let frozeAt = 0;
  try {
    const checked = await port.ask({ requestId, frameId, step: 'check' }, CHECK_LIMIT_MS);
    if (checked?.state === 'busy') return { refusal: { kind: 'busy' } };
    if ((checked?.state === 'in-place' || checked?.state === 'needs-move') && checked.geometry.hidden && !port.drawsHidden()) {
      if (facts) facts.geometry = checked.geometry;
      if (checked.state === 'needs-move') return { refusal: { kind: 'not-drawing' } };
      return shootUndrawn(timed, judge, deps, facts);
    }
    if (checked?.state !== 'needs-move') {
      if (facts && checked?.state === 'in-place') facts.geometry = checked.geometry;
      return { value: await timed() };
    }
    if (!checked.geometry.hidden) {
      const freeze = await port.freeze().catch((): TabFreeze => ({ state: 'failed' }));
      if (freeze.state === 'failed') return { value: await timed() };
      if (freeze.state === 'held') {
        unfreeze = freeze.lift;
        frozeAt = deps.now();
      }
    }
    sentMove = true;
    const answer = await port.ask({ requestId, frameId, step: 'move' }, STEP_LIMIT_MS);
    if (answer === null) {
      if (facts) facts.moveAnsweredLate = true;
      return { refusal: { kind: 'late' } };
    }
    if (answer.state === 'busy') return { refusal: { kind: 'busy' } };
    if (answer.state !== 'moved') return { value: await timed() };
    const geometry = answer.geometry;
    if (facts) {
      facts.viewMoved = true;
      facts.geometry = geometry;
    }
    const whole = paintsWhole(geometry);
    if (!whole.whole) return { refusal: { kind: 'not-whole', why: whole.why } };
    const painting = deps.now();
    const paint = async (): Promise<T | typeof STALLED> => {
      const left = MOVED_SHOOT_LIMIT_MS - (deps.now() - painting);
      if (left <= 0) return STALLED;
      const shot = (async () => {
        if (geometry.hidden) await port.warm().catch(() => undefined);
        return timed();
      })();
      shot.catch(() => undefined);
      return Promise.race([shot, deps.sleep(left).then((): typeof STALLED => STALLED)]);
    };
    let undrawn = 0;
    let attempts = 0;
    let drawnAt: number | undefined;
    const attempt = async (): Promise<{ shot: T | typeof STALLED } | { undrawn: unknown }> => {
      attempts += 1;
      try {
        const shot = await paint();
        if (shot !== STALLED) drawnAt ??= deps.now();
        return { shot };
      } catch (error) {
        if (!isUndrawnSurface(error)) throw error;
        undrawn += 1;
        return { undrawn: error };
      }
    };
    const verdict = (tried: { shot: T | typeof STALLED } | { undrawn: unknown }): Judged | typeof STALLED | 'undrawn' =>
      'undrawn' in tried ? 'undrawn' : tried.shot === STALLED ? STALLED : judge(tried.shot);
    let tried: { shot: T | typeof STALLED } | { undrawn: unknown };
    let judged: Judged | typeof STALLED | 'undrawn';
    try {
      tried = await attempt();
      judged = verdict(tried);
      const gap = (): number => (judged === 'undrawn' ? undrawnRetryMs(undrawn) : PAINT_RETRY_MS);
      while (
        (judged === 'short' && deps.now() - (drawnAt ?? painting) < PAINT_LIMIT_MS) ||
        (judged === 'undrawn' && deps.now() - painting + gap() < MOVED_SHOOT_LIMIT_MS)
      ) {
        await deps.sleep(gap());
        tried = await attempt();
        judged = verdict(tried);
      }
    } finally {
      if (facts) {
        facts.paintMs = (facts.paintMs ?? 0) + Math.round(deps.now() - painting);
        facts.attempts = (facts.attempts ?? 0) + attempts;
        facts.undrawnAttempts = (facts.undrawnAttempts ?? 0) + undrawn;
      }
    }
    if ('undrawn' in tried) throw tried.undrawn;
    const value = tried.shot;
    if (value === STALLED) {
      if (facts) facts.stalledStep = 'capture';
      return { refusal: { kind: 'stalled' } };
    }
    if (judged === 'short' && geometry.hidden) return { value, refusal: { kind: 'not-whole', why: 'hidden-tab' } };
    return { value };
  } finally {
    if (sentMove) {
      const restored = await port.ask({ requestId, frameId, step: 'restore' }, STEP_LIMIT_MS);
      if (facts) facts.restore = restored?.state === 'kept' ? 'kept' : restored === null ? 'silent' : 'restored';
    }
    unfreeze?.();
    if (facts) facts.freezeMs = (facts.freezeMs ?? 0) + (unfreeze === undefined ? 0 : Math.round(deps.now() - frozeAt));
    if (facts) facts.revealMs += Math.round(deps.now() - began - ((facts.captureMs ?? 0) - capturedBefore));
  }
}

/** A view Chromium is not drawing gets one bounded try: neither a later frame nor a retry will draw it (ONL-3479). */
async function shootUndrawn<T>(
  timed: () => Promise<T>,
  judge: (value: T) => Judged,
  deps: CaptureViewDeps,
  facts: RevealFacts | undefined,
): Promise<CaptureViewOutcome<T>> {
  const shot = timed();
  shot.catch(() => undefined);
  let value: T | typeof STALLED;
  try {
    value = await Promise.race([shot, deps.sleep(HIDDEN_SHOOT_LIMIT_MS).then((): typeof STALLED => STALLED)]);
  } catch (error) {
    if (isUndrawnSurface(error)) return { refusal: { kind: 'not-drawing' } };
    throw error;
  }
  if (value === STALLED) {
    if (facts) facts.stalledStep = 'capture';
    return { refusal: { kind: 'not-drawing' } };
  }
  return judge(value) === 'short' ? { refusal: { kind: 'not-drawing' } } : { value };
}

/** The rows of an image a capture painted past its surface repeat its top (ONL-3031). */
export function imageRepeatsRows(image: Pick<NativeImage, 'getSize' | 'toBitmap'>): boolean {
  const { width, height } = image.getSize();
  const bitmap = image.toBitmap();
  const stride = width * 4;
  if (height < 8 || bitmap.length < stride * height) return false;
  const rows: string[] = [];
  for (let row = 0; row < height; row += 1) {
    rows.push(createHash('sha1').update(bitmap.subarray(row * stride, (row + 1) * stride)).digest('base64'));
  }
  return repeatedRowsShift(rows) !== null;
}

type TabFreezer = (contentsId: number) => Promise<TabFreeze>;

let tabFreezer: TabFreezer | undefined;

export function seatTabFreezer(freezer: TabFreezer | undefined): void {
  tabFreezer = freezer;
}

export function captureViewPort(host: WebContents): CaptureViewPort {
  return {
    id: host.id,
    ask: (request, limitMs) => new Promise((resolve) => {
      if (host.isDestroyed()) {
        resolve(null);
        return;
      }
      const done = (answer: CaptureViewAnswer | null): void => {
        clearTimeout(timer);
        if (!host.isDestroyed()) unhear();
        resolve(answer);
      };
      const listen = (_event: unknown, answer: CaptureViewAnswer): void => {
        if (answer?.requestId === request.requestId && answer.step === request.step) done(answer);
      };
      const timer = setTimeout(() => done(null), limitMs);
      const unhear = onView(host, IPC_SEND.canvasCaptureViewed, listen);
      host.send(IPC_EMIT.canvasCaptureView, request);
    }),
    freeze: () => tabFreezer?.(host.id) ?? Promise.resolve({ state: 'not-shown' }),
    warm: async () => {
      if (!host.isDestroyed()) await host.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true });
    },
    drawsHidden: () => {
      const facts = tabDrawingFacts(host.id);
      return facts?.hiddenViewsDraw === true && facts.tabShown;
    },
  };
}
