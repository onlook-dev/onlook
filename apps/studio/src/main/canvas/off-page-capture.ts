import { randomUUID } from 'node:crypto';
import { resolveNodePageId, type CanvasDoc, type CanvasNode, type FrameCaptureResult } from '@studio/events';
import { createKeyedQueue } from '../lib/keyed-queue.js';

type CapturePhase = 'queued' | 'loading' | 'painting' | 'capturing' | 'completed' | 'failed' | 'cancelled';
type CaptureEvent = 'start' | 'loaded' | 'painted' | 'captured' | 'fail' | 'cancel';

const NEXT: Partial<Record<CapturePhase, Partial<Record<CaptureEvent, CapturePhase>>>> = {
  queued: { start: 'loading', fail: 'failed', cancel: 'cancelled' },
  loading: { loaded: 'painting', fail: 'failed', cancel: 'cancelled' },
  painting: { painted: 'capturing', fail: 'failed', cancel: 'cancelled' },
  capturing: { captured: 'completed', fail: 'failed', cancel: 'cancelled' },
};

const CANCELLED = 'FRAME_CAPTURE_CANCELLED: the Frame or Page changed during the fresh screenshot. Request a new capture.';

export interface OffPageCaptureSurface {
  load(): Promise<void>;
  paint(): Promise<void>;
  capture(): Promise<string>;
  dispose(): void;
}

type PagedSnapshot = { doc: CanvasDoc | null; currentPageId: string | undefined };

export async function withOffPageCapture(snapshot: PagedSnapshot, frameId: string, observe: (listener: (snapshot: PagedSnapshot) => void) => () => void, render: (signal: AbortSignal) => Promise<FrameCaptureResult>): Promise<FrameCaptureResult> {
  const owner = new AbortController();
  const identity = offPageCaptureIdentity(snapshot, frameId);
  const stop = observe(latest => { if (offPageCaptureIdentity(latest, frameId) !== identity) owner.abort(); });
  try {
    const result = await render(owner.signal);
    return owner.signal.aborted ? { ok: false, reason: CANCELLED } : result;
  } finally { stop(); }
}

export function offPageCaptureIdentity(snapshot: PagedSnapshot, frameId: string): string {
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
    run(key: string, signal: AbortSignal, open: (id: string) => OffPageCaptureSurface, timeoutMs = 10_000): Promise<FrameCaptureResult> {
      const owner = { id: randomUUID(), phase: 'queued' as CapturePhase };
      let surface: OffPageCaptureSurface | undefined;
      const transition = (event: CaptureEvent): boolean => {
        const next = NEXT[owner.phase]?.[event];
        if (next === undefined) return false;
        owner.phase = next;
        return true;
      };
      const completion = new Promise<FrameCaptureResult>((resolve) => {
        const finish = (event: CaptureEvent, result: FrameCaptureResult): void => {
          if (!transition(event)) return;
          clearTimeout(deadline);
          signal.removeEventListener('abort', cancel);
          try { surface?.dispose(); }
          catch {}
          finally { resolve(result); }
        };
        const cancel = (): void => finish('cancel', { ok: false, reason: CANCELLED });
        const deadline = setTimeout(() => finish('fail', { ok: false, reason: 'FRAME_CAPTURE_TIMEOUT: the fresh page did not finish loading or rendering in time.' }), timeoutMs);
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) { cancel(); return; }
        const render = async (): Promise<void> => {
          if (!transition('start')) return;
          try {
            surface = open(owner.id);
            if (owner.phase !== 'loading') { surface.dispose(); return; }
            await surface.load();
            if (!transition('loaded')) return;
            await surface.paint();
            if (!transition('painted')) return;
            const pngBase64 = await surface.capture();
            finish('captured', { ok: true, pngBase64, source: 'fresh-page' });
          } catch {
            finish('fail', { ok: false, reason: 'The fresh page could not be loaded or captured. Check that the Frame’s server is running and its saved URL is reachable.' });
          }
        };
        void queue.run(key, async () => { await Promise.race([render(), completion]); });
      });
      return completion;
    },
  };
}
