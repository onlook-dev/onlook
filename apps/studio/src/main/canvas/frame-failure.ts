import type { EvaluateResult, FrameCaptureResult } from '@studio/events';
import type { OutsideAgentErrorReason } from '../telemetry/events.js';

/** `script_error`: the script the agent sent threw or couldn't return its result; `onlook_failed` is Onlook's side; a page that never answers can be either. */
export type FrameFailure = Extract<OutsideAgentErrorReason, 'script_error' | 'page_not_responding' | 'frame_not_loaded' | 'frame_on_other_page' | 'not_found' | 'onlook_failed' | 'person_busy' | 'project_not_open'>;

export interface FrameRefusal {
  ok: false;
  reason: string;
  failure: FrameFailure;
}

export type FrameEvaluation = Extract<EvaluateResult, { ok: true }> | FrameRefusal;
export type FrameCapture = Extract<FrameCaptureResult, { ok: true }> | (Extract<FrameCaptureResult, { ok: false }> & FrameRefusal);

export function frameRefusal(failure: FrameFailure, reason: string): FrameRefusal {
  return { ok: false, reason, failure };
}
