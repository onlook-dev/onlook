import { Worker } from 'node:worker_threads';
import type { VisualReviewMetrics } from '@studio/events';
import type { CompareReason } from './compare.js';
import type { CompareReply, CompareRequest } from './compare-protocol.js';

export type CompareCallOutcome =
  | { ok: true; diffPng: Uint8Array; metrics: VisualReviewMetrics }
  | { ok: false; reason: CompareReason | 'worker-failed' };

type Settled = CompareCallOutcome;

/**
 * The comparison runs in its own thread: decoding and diffing a multi-megapixel capture would
 * otherwise stall every Frame and every IPC answer in main.
 *
 * One worker serves every request in order. A cancelled request is flagged through shared memory
 * and resolves at once, while the worker stops it at its next bounded stage; the stale work can
 * delay the next comparison by at most one stage, never for its whole run. A dead worker settles
 * everything pending as `worker-failed` and the next comparison starts a fresh one.
 */
export class CompareClient {
  private worker: Worker | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private nextId = 0;
  private readonly pending = new Map<number, (outcome: Settled) => void>();
  private readonly workerUrl: URL;

  constructor(workerUrl: URL) {
    this.workerUrl = workerUrl;
  }

  /** A finished comparison leaves the worker's heap behind; releasing it after a short idle keeps the app's footprint flat. */
  private releaseWhenIdle(worker: Worker): void {
    if (this.pending.size > 0) return;
    worker.unref();
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.worker !== worker || this.pending.size > 0) return;
      this.worker = undefined;
      void worker.terminate();
    }, 5_000);
    this.idleTimer.unref?.();
  }

  private start(): Worker {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.worker !== undefined) return this.worker;
    const worker = new Worker(this.workerUrl);
    this.worker = worker;
    worker.unref();
    worker.on('message', (reply: CompareReply) => {
      if (this.worker !== worker) return;
      const settle = this.pending.get(reply.id);
      this.pending.delete(reply.id);
      this.releaseWhenIdle(worker);
      settle?.(reply.ok
        ? { ok: true, diffPng: reply.diffPng, metrics: reply.metrics }
        : { ok: false, reason: reply.reason });
    });
    const died = (): void => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      for (const settle of this.pending.values()) settle({ ok: false, reason: 'worker-failed' });
      this.pending.clear();
    };
    worker.on('error', died);
    worker.on('exit', died);
    return worker;
  }

  compare(baseline: Uint8Array, current: Uint8Array, signal?: AbortSignal): Promise<Settled> {
    if (signal?.aborted) return Promise.resolve({ ok: false, reason: 'cancelled' });
    let worker: Worker;
    try {
      worker = this.start();
    } catch {
      return Promise.resolve({ ok: false, reason: 'worker-failed' });
    }
    const id = ++this.nextId;
    const cancel = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const flag = new Int32Array(cancel);
    return new Promise((resolve) => {
      let settled = false;
      const settle = (outcome: Settled): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', stop);
        resolve(outcome);
      };
      const stop = (): void => {
        Atomics.store(flag, 0, 1);
        this.pending.delete(id);
        this.releaseWhenIdle(worker);
        settle({ ok: false, reason: 'cancelled' });
      };
      this.pending.set(id, settle);
      signal?.addEventListener('abort', stop, { once: true });
      worker.ref();
      try {
        worker.postMessage({ id, baseline, current, signal: cancel } satisfies CompareRequest);
      } catch {
        this.pending.delete(id);
        if (this.pending.size === 0) worker.unref();
        settle({ ok: false, reason: 'worker-failed' });
      }
    });
  }

  /** Ends the worker; every request still pending is answered `worker-failed`, never left hanging. */
  close(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const worker = this.worker;
    this.worker = undefined;
    for (const settle of this.pending.values()) settle({ ok: false, reason: 'worker-failed' });
    this.pending.clear();
    if (worker !== undefined) void worker.terminate();
  }
}
