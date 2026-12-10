import { Worker } from 'node:worker_threads';
import type { VisualReviewMetrics } from '@studio/events';
import type { CompareReason } from './compare.js';
import type { CompareReply, CompareRequest } from './compare-protocol.js';

export type CompareCallOutcome =
  | { ok: true; diffPng: Uint8Array; metrics: VisualReviewMetrics }
  | { ok: false; reason: CompareReason | 'cancelled' | 'worker-failed' };

type Settled = CompareCallOutcome;

/**
 * The comparison runs in its own thread: decoding and diffing a multi-megapixel capture would
 * otherwise stall every Frame and every IPC answer in main.
 */
export class CompareClient {
  private worker: Worker | undefined;
  private nextId = 0;
  private readonly pending = new Map<number, (outcome: Settled) => void>();
  private readonly workerUrl: URL;

  constructor(workerUrl: URL) {
    this.workerUrl = workerUrl;
  }

  private start(): Worker {
    if (this.worker !== undefined) return this.worker;
    const worker = new Worker(this.workerUrl);
    this.worker = worker;
    worker.unref();
    worker.on('message', (reply: CompareReply) => {
      if (this.worker !== worker) return;
      const settle = this.pending.get(reply.id);
      this.pending.delete(reply.id);
      if (this.pending.size === 0) worker.unref();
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
    return new Promise((resolve) => {
      let settled = false;
      const settle = (outcome: Settled): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', cancel);
        resolve(outcome);
      };
      const cancel = (): void => {
        this.pending.delete(id);
        settle({ ok: false, reason: 'cancelled' });
      };
      this.pending.set(id, settle);
      signal?.addEventListener('abort', cancel, { once: true });
      worker.ref();
      try {
        worker.postMessage({ id, baseline, current } satisfies CompareRequest);
      } catch {
        this.pending.delete(id);
        if (this.pending.size === 0) worker.unref();
        settle({ ok: false, reason: 'worker-failed' });
      }
    });
  }

  close(): void {
    const worker = this.worker;
    this.worker = undefined;
    for (const settle of this.pending.values()) settle({ ok: false, reason: 'worker-failed' });
    this.pending.clear();
    if (worker !== undefined) void worker.terminate();
  }
}
