import type { VisualReviewMetrics } from '@studio/events';
import type { CompareReason } from './compare.js';

/** What crosses to the comparison worker and back; two whole PNGs go one way, one diff comes back. */
export interface CompareRequest {
  id: number;
  baseline: Uint8Array;
  current: Uint8Array;
}

export type CompareReply =
  | { id: number; ok: true; diffPng: Uint8Array; metrics: VisualReviewMetrics }
  | { id: number; ok: false; reason: CompareReason };
