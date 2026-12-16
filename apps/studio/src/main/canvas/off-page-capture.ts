import { randomUUID } from 'node:crypto';
import { resolveNodePageId, type CanvasNode, type CanvasNodeId } from '@studio/events';
import { createKeyedQueue } from '../lib/keyed-queue.js';
import { frameRefusal, type FrameCapture, type FrameFailure } from './frame-failure.js';
import type { CanvasPagedSnapshot } from './host.js';

type CapturePhase = 'queued' | 'loading' | 'painting' | 'capturing' | 'completed' | 'failed' | 'cancelled';
type CaptureEvent = 'start' | 'loaded' | 'painted' | 'captured' | 'fail' | 'cancel';

const NEXT: Partial<Record<CapturePhase, Partial<Record<CaptureEvent, CapturePhase>>>> = {
  queued: { start: 'loading', fail: 'failed', cancel: 'cancelled' },
  loading: { loaded: 'painting', fail: 'failed', cancel: 'cancelled' },
  painting: { painted: 'capturing', fail: 'failed', cancel: 'cancelled' },
  capturing: { captured: 'completed', fail: 'failed', cancel: 'cancelled' },
};

const CANCELLED = 'FRAME_CAPTURE_CANCELLED: the Frame or Page changed during the fresh screenshot. Request a new capture.';
const CANCELLED_BY_TURN = 'FRAME_CAPTURE_CANCELLED: the turn was cancelled, so the fresh screenshot stopped.';
const WAITED = 'FRAME_CAPTURE_BUSY: other fresh screenshots of this project were still running, so this one never started. Ask again.';
const TIMEOUT = 'FRAME_CAPTURE_TIMEOUT: the fresh page did not finish loading or rendering in time. Check that the Frame’s server answers its saved URL, then try again.';
const NO_WINDOW = 'Onlook could not open a hidden page for the fresh screenshot.';

/** One sentence for every failure is wrong about most of them, so each rendering phase says what it was doing (ONL-3400). */
const FAILED_WHILE: Record<'loading' | 'painting' | 'capturing', string> = {
  loading: 'The fresh page could not be loaded. Check that the Frame’s server is running and its saved URL is reachable.',
  painting: 'The fresh page loaded but did not finish rendering.',
  capturing: 'The fresh page could not be turned into an image.',
};

/** A failure that names itself; anything else is described by the phase it happened in. */
export class OffPageCaptureFailure extends Error {
  constructor(readonly failure: FrameFailure, readonly reason: string) {
    super(reason);
  }
}

export interface OffPageCaptureSurface {
  load(): Promise<void>;
  paint(): Promise<void>;
  capture(): Promise<string>;
  dispose(): void;
}

export async function withOffPageCapture(snapshot: CanvasPagedSnapshot, frameId: CanvasNodeId, observe: (listener: (snapshot: CanvasPagedSnapshot) => void) => () => void, render: (signal: AbortSignal) => Promise<FrameCapture>, turnSignal?: AbortSignal): Promise<FrameCapture> {
  const owner = new AbortController();
  const identity = offPageCaptureIdentity(snapshot, frameId);
  const stop = observe(latest => { if (offPageCaptureIdentity(latest, frameId) !== identity) owner.abort(CANCELLED); });
  const turnCancelled = (): void => owner.abort(CANCELLED_BY_TURN);
  turnSignal?.addEventListener('abort', turnCancelled, { once: true });
  if (turnSignal?.aborted === true) turnCancelled();
  try {
    const result = await render(owner.signal);
    return owner.signal.aborted ? frameRefusal('frame_not_loaded', cancelledReason(owner.signal)) : result;
  } finally {
    stop();
    turnSignal?.removeEventListener('abort', turnCancelled);
  }
}

function cancelledReason(signal: AbortSignal): string {
  return signal.reason === CANCELLED_BY_TURN ? CANCELLED_BY_TURN : CANCELLED;
}

export function offPageCaptureIdentity(snapshot: CanvasPagedSnapshot, frameId: CanvasNodeId): string {
  const { doc, currentPageId } = snapshot;
  const node = doc?.nodes[frameId];
  if (!doc || !node || currentPageId === undefined) return '';
  const pageId = resolveNodePageId(doc, node);
  return JSON.stringify([doc.docId, currentPageId, doc.pages[currentPageId], doc.pages[pageId], node]);
}

export function offPageCaptureDimensions(node: CanvasNode): { width: number; height: number } | undefined {
  if ((node.kind !== 'browser' && node.kind !== 'artifact') ||
    ![node.width, node.height].every(value => Number.isFinite(value) && value >= 1 && value <= 16384) ||
    node.width * node.height > 32_000_000) return undefined;
  return { width: Math.round(node.width), height: Math.round(node.height) };
}

export function createOffPageCaptures() {
  const queue = createKeyedQueue<string>();
  return {
    run(key: string, signal: AbortSignal, open: (id: string) => OffPageCaptureSurface, bounds: { timeoutMs?: number; queueWaitMs?: number } = {}): Promise<FrameCapture> {
      const { timeoutMs = 10_000, queueWaitMs = 30_000 } = bounds;
      const owner = { id: randomUUID(), phase: 'queued' as CapturePhase };
      let surface: OffPageCaptureSurface | undefined;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const transition = (event: CaptureEvent): boolean => {
        const next = NEXT[owner.phase]?.[event];
        if (next === undefined) return false;
        owner.phase = next;
        return true;
      };
      const completion = new Promise<FrameCapture>((resolve) => {
        const finish = (event: CaptureEvent, result: FrameCapture): void => {
          if (!transition(event)) return;
          clearTimeout(deadline);
          signal.removeEventListener('abort', cancel);
          try { surface?.dispose(); }
          catch {}
          finally { resolve(result); }
        };
        const cancel = (): void => finish('cancel', frameRefusal('frame_not_loaded', cancelledReason(signal)));
        const expire = (failure: FrameFailure, reason: string, milliseconds: number): void => {
          clearTimeout(deadline);
          deadline = setTimeout(() => finish('fail', frameRefusal(failure, reason)), milliseconds);
        };
        // The wait behind other captures is bounded apart from rendering, so a queued request neither
        // spends another's time nor opens a window it is already too late to use (ONL-3400).
        expire('onlook_failed', WAITED, queueWaitMs);
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) { cancel(); return; }
        const render = async (): Promise<void> => {
          if (!transition('start')) return;
          expire('page_not_responding', TIMEOUT, timeoutMs);
          try { surface = open(owner.id); }
          catch { finish('fail', frameRefusal('onlook_failed', NO_WINDOW)); return; }
          try {
            if (owner.phase !== 'loading') { surface.dispose(); return; }
            await surface.load();
            if (!transition('loaded')) return;
            await surface.paint();
            if (!transition('painted')) return;
            const pngBase64 = await surface.capture();
            finish('captured', { ok: true, pngBase64, source: 'fresh-page' });
          } catch (error) {
            finish('fail', failedIn(error, owner.phase));
          }
        };
        void queue.run(key, async () => { await Promise.race([render(), completion]); });
      });
      return completion;
    },
  };
}

function failedIn(error: unknown, phase: CapturePhase): FrameCapture {
  if (error instanceof OffPageCaptureFailure) return frameRefusal(error.failure, error.reason);
  return phase === 'painting' || phase === 'capturing' ? frameRefusal('onlook_failed', FAILED_WHILE[phase]) : frameRefusal('frame_not_loaded', FAILED_WHILE.loading);
}
