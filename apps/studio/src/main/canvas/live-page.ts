import { performance } from 'node:perf_hooks';
import type { FrameFacts } from '@studio/events';
import type { FrameMirrorReader, FrameMirrorWatcher } from './mirror.js';

/** A reopened tab reports its Frames well after the document is back — a cold renderer, its webview and the page all have to arrive — so a tool called in that moment waits instead of refusing (ONL-3503). */
const LIVE_PAGE_WAIT_MS = 20_000;

/** The facts once the mirror holds a page the guest tools can address, or the latest facts when the wait ends without one. */
export type LivePageWait = () => Promise<FrameFacts | undefined>;

/** One wait, each phase naming the event that ended it; a mirror that already answers never enters one. */
type Phase = 'watching' | 'reported' | 'closed' | 'ran-out' | 'cancelled';

export interface LivePageWaitDeps {
  mirror: FrameMirrorReader;
  watcher: FrameMirrorWatcher;
  docId: string;
  frameId: string;
  limitMs?: number;
  signal?: AbortSignal;
  /** Whether a tab that could still mount the Frame is open, asked again each time the mirror changes. */
  open?: () => boolean;
  /** How long the wait took, reported only when it watched. */
  waited?: (ms: number) => void;
}

/** Main refuses a frame it cannot address, so an entry without a guest id is not a page yet. */
function addresses(facts: FrameFacts): boolean {
  return facts.webContentsId !== undefined;
}

/** A Frame the renderer has given up on gets no guest, so the mirror's answer for it is already final (ONL-3503). */
function answers(facts: FrameFacts | undefined): facts is FrameFacts {
  if (facts === undefined) return false;
  return addresses(facts) || facts.crashed === true || facts.loadFailed === true || facts.health === 'unreachable';
}

export function livePageWait(deps: LivePageWaitDeps): LivePageWait {
  const { mirror, watcher, docId, frameId } = deps;
  const limitMs = deps.limitMs ?? LIVE_PAGE_WAIT_MS;
  const latest = (): FrameFacts | undefined => mirror.peek(docId, frameId);

  return () => {
    const first = latest();
    if (answers(first)) return Promise.resolve(first);

    const began = performance.now();
    return new Promise<FrameFacts | undefined>((resolve) => {
      let phase: Phase = 'watching';
      const settle = (next: Exclude<Phase, 'watching'>, facts: FrameFacts | undefined): void => {
        if (phase !== 'watching') return;
        phase = next;
        clearTimeout(timer);
        unwatch();
        deps.signal?.removeEventListener('abort', cancel);
        deps.waited?.(Math.round(performance.now() - began));
        resolve(facts);
      };
      const cancel = (): void => settle('cancelled', latest());
      const timer = setTimeout(() => settle('ran-out', latest()), limitMs);
      const unwatch = watcher.watch(docId, () => {
        const facts = latest();
        if (answers(facts)) settle('reported', facts);
        else if (deps.open?.() === false) settle('closed', facts);
      });
      deps.signal?.addEventListener('abort', cancel, { once: true });
      if (deps.signal?.aborted === true) cancel();
    });
  };
}
