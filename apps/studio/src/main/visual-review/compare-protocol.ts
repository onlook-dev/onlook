import type { VisualReviewMetrics } from '@studio/events';
import type { CompareReason } from './compare.js';

/**
 * What crosses to the comparison worker and back. `signal` is one shared Int32: the worker reads
 * it between bounded stages, so a request the caller gave up on stops instead of running unseen.
 */
export interface CompareRequest {
  id: number;
  baseline: Uint8Array;
  current: Uint8Array;
  signal?: SharedArrayBuffer;
}

export type CompareReply =
  | { id: number; ok: true; diffPng: Uint8Array; metrics: VisualReviewMetrics }
  | { id: number; ok: false; reason: CompareReason };
