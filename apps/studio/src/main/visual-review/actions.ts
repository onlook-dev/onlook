/**
 * Visual Review's decisions, apart from Electron and the Frame host so they can be driven with
 * fakes. `index.ts` wires them to the real capture path and the typed bridge.
 */

import type {
  VisualReviewCaptureBaselineRequest,
  VisualReviewCaptureFacts,
  VisualReviewCaptureProblem,
  VisualReviewFailure,
  VisualReviewFrameState,
  VisualReviewImageKind,
  VisualReviewIncompatibility,
  VisualReviewOutcome,
  VisualReviewWarning,
} from '@studio/events';
import type { ImageBytes } from '@studio/events';
import type { CompareCallOutcome } from './compare-client.js';
import { beginFlight, cancelFlight, endFlight, isBusy } from './flights.js';
import {
  deleteBaseline as deleteStoredBaseline,
  hasBaseline,
  readVisualReviewImage,
  saveBaseline,
  saveComparison,
  VisualReviewStoreError,
  visualReviewStateOf,
} from './store.js';

export interface VisualReviewDeps {
  /** Captures one Frame through Onlook's own path. */
  capture: (cwd: string, frameId: string, frameName: string, signal: AbortSignal) => Promise<
    | { ok: true; evidence: { png: Uint8Array; facts: VisualReviewCaptureFacts; warnings: VisualReviewWarning[] } }
    | { ok: false; reason: Extract<VisualReviewFailure, 'cancelled' | 'capture-failed'>; problem?: VisualReviewCaptureProblem }
  >;
  compare: (baseline: Uint8Array, current: Uint8Array, signal: AbortSignal) => Promise<CompareCallOutcome>;
  /** Resolves the Frame's name when it belongs to this Project, refuses otherwise. */
  frameNamed: (cwd: string, frameId: unknown) => Promise<{ ok: true; name: string } | { ok: false; reason: 'frame-not-in-project' }>;
}

export interface VisualReviewActions {
  stateOf(cwd: string, frameId: string): VisualReviewOutcome;
  captureBaseline(cwd: string, request: VisualReviewCaptureBaselineRequest): Promise<VisualReviewOutcome>;
  compareFrame(cwd: string, frameId: string): Promise<VisualReviewOutcome>;
  deleteBaseline(cwd: string, frameId: unknown): VisualReviewOutcome;
  imageOf(cwd: string, frameId: unknown, kind: unknown, comparisonId?: unknown): ImageBytes | null;
  cancel(cwd: string, frameId: unknown): void;
}

function storeFailure(error: unknown): VisualReviewOutcome {
  if (error instanceof VisualReviewStoreError) return { ok: false, reason: error.problem };
  return { ok: false, reason: 'write-failed' };
}

export function incompatibleOf(baseline: VisualReviewCaptureFacts, current: VisualReviewCaptureFacts): VisualReviewIncompatibility | null {
  if (baseline.url !== current.url) return 'url-changed';
  const a = baseline.viewport;
  const b = current.viewport;
  if (a !== null && b !== null && (a.width !== b.width || a.height !== b.height || a.devicePixelRatio !== b.devicePixelRatio)) return 'viewport-changed';
  return null;
}

export function warningsOf(baseline: VisualReviewCaptureFacts, current: VisualReviewCaptureFacts, captureWarnings: readonly VisualReviewWarning[]): VisualReviewWarning[] {
  const warnings = new Set<VisualReviewWarning>(captureWarnings);
  if (baseline.source === 'fresh-page') warnings.add('baseline-fresh-page');
  if (baseline.scroll !== null && current.scroll !== null && (baseline.scroll.x !== current.scroll.x || baseline.scroll.y !== current.scroll.y)) warnings.add('scroll-differs');
  return [...warnings];
}

export function createVisualReviewActions(deps: VisualReviewDeps): VisualReviewActions {
  const stateOf = (cwd: string, frameId: string): VisualReviewOutcome => {
    try {
      return { ok: true, state: { ...visualReviewStateOf(cwd, frameId), busy: isBusy(cwd, frameId) } };
    } catch (error) {
      return storeFailure(error);
    }
  };

  const captureBaseline = async (cwd: string, request: VisualReviewCaptureBaselineRequest): Promise<VisualReviewOutcome> => {
    const frame = await deps.frameNamed(cwd, request?.frameId);
    if (!frame.ok) return frame;
    const frameId = request.frameId;
    try {
      if (hasBaseline(cwd, frameId) && request.replace !== true) return { ok: false, reason: 'baseline-exists' };
    } catch (error) {
      return storeFailure(error);
    }
    const flight = beginFlight(cwd, frameId);
    if (flight === null) return { ok: false, reason: 'busy' };
    try {
      const captured = await deps.capture(cwd, frameId, frame.name, flight.signal);
      if (!captured.ok) {
        return captured.problem === undefined
          ? { ok: false, reason: captured.reason }
          : { ok: false, reason: captured.reason, problem: captured.problem };
      }
      // The Frame or Project can be removed while the capture runs; evidence for it must not be recreated.
      if (flight.signal.aborted) return { ok: false, reason: 'cancelled' };
      const stillThere = await deps.frameNamed(cwd, frameId);
      if (!stillThere.ok) return stillThere;
      saveBaseline(cwd, frameId, captured.evidence.png, captured.evidence.facts);
      return { ok: true, state: { ...visualReviewStateOf(cwd, frameId), busy: false } };
    } catch (error) {
      return storeFailure(error);
    } finally {
      endFlight(cwd, frameId);
    }
  };

  const compareFrame = async (cwd: string, frameId: string): Promise<VisualReviewOutcome> => {
    const frame = await deps.frameNamed(cwd, frameId);
    if (!frame.ok) return frame;
    let baselineState: VisualReviewFrameState;
    try {
      baselineState = visualReviewStateOf(cwd, frameId);
    } catch (error) {
      return storeFailure(error);
    }
    const baseline = baselineState.baseline;
    if (baseline === null) return { ok: false, reason: 'no-baseline' };
    const baselineImage = readVisualReviewImage(cwd, frameId, 'baseline');
    if (baselineImage === null) return { ok: false, reason: 'unreadable-evidence' };
    const flight = beginFlight(cwd, frameId);
    if (flight === null) return { ok: false, reason: 'busy' };
    try {
      const captured = await deps.capture(cwd, frameId, frame.name, flight.signal);
      if (!captured.ok) {
        return captured.problem === undefined
          ? { ok: false, reason: captured.reason }
          : { ok: false, reason: captured.reason, problem: captured.problem };
      }
      // A comparison against a Frame that is gone would outlive it as orphaned evidence.
      const stillThere = await deps.frameNamed(cwd, frameId);
      if (!stillThere.ok) return stillThere;
      const facts = captured.evidence.facts;
      const warnings = warningsOf(baseline.facts, facts, captured.evidence.warnings);
      let incompatible = incompatibleOf(baseline.facts, facts);
      let diffPng: Uint8Array | null = null;
      let metrics = null;
      if (incompatible === null) {
        const compared = await deps.compare(baselineImage.bytes, captured.evidence.png, flight.signal);
        if (compared.ok) {
          diffPng = compared.diffPng;
          metrics = compared.metrics;
        } else if (compared.reason === 'size-mismatch' || compared.reason === 'unreadable-image') {
          incompatible = compared.reason;
        } else if (compared.reason === 'cancelled') {
          return { ok: false, reason: 'cancelled' };
        } else if (compared.reason === 'queue-full') {
          return { ok: false, reason: 'overloaded' };
        } else {
          return { ok: false, reason: 'compare-failed' };
        }
      }
      // Last look before the commit: the Frame or the Project can be removed while the worker compares.
      if (flight.signal.aborted) return { ok: false, reason: 'cancelled' };
      const owned = await deps.frameNamed(cwd, frameId);
      if (!owned.ok) return owned;
      saveComparison(cwd, frameId, {
        facts,
        baselineFacts: baseline.facts,
        currentPng: captured.evidence.png,
        diffPng,
        metrics,
        warnings,
        incompatible,
      });
      return { ok: true, state: { ...visualReviewStateOf(cwd, frameId), busy: false } };
    } catch (error) {
      return storeFailure(error);
    } finally {
      endFlight(cwd, frameId);
    }
  };

  const deleteBaseline = (cwd: string, frameId: unknown): VisualReviewOutcome => {
    if (typeof frameId !== 'string' || frameId === '') return { ok: false, reason: 'frame-not-in-project' };
    if (isBusy(cwd, frameId)) return { ok: false, reason: 'busy' };
    try {
      if (!deleteStoredBaseline(cwd, frameId)) return { ok: false, reason: 'no-baseline' };
      return stateOf(cwd, frameId);
    } catch (error) {
      return storeFailure(error);
    }
  };

  const imageOf = (cwd: string, frameId: unknown, kind: unknown, comparisonId?: unknown): ImageBytes | null => {
    if (typeof frameId !== 'string' || frameId === '') return null;
    if (kind !== 'baseline' && kind !== 'current' && kind !== 'diff') return null;
    if (comparisonId !== undefined && typeof comparisonId !== 'string') return null;
    try {
      return readVisualReviewImage(cwd, frameId, kind satisfies VisualReviewImageKind, comparisonId);
    } catch {
      return null;
    }
  };

  return { stateOf, captureBaseline, compareFrame, deleteBaseline, imageOf, cancel: cancelFlight };
}
