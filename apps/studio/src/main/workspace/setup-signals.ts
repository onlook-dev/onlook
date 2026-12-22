// Declared apart from the agent host so the setup machine's import graph never reaches the SDK module (ONL-2179).

import type { BrowserNode, PreviewClaim, ProjectSetupResult, StudioEvent } from '@studio/events';
import { canonicalPath } from '../lib/canonical-path.js';
import { log } from '../log/index.js';
import { t } from '@studio/i18n';
import type { CancelToken } from './cancel.js';

export type FirstFrameAnswer =
  | { kind: 'placed'; node: BrowserNode }
  | { kind: 'already-shown'; node: BrowserNode }
  | { kind: 'not-placed'; reason: string }
  | { kind: 'no-setup' };

const logger = log('workspace');

export type StartOutcome =
  | { kind: 'reported'; preview: PreviewClaim; frame: FirstFrameAnswer }
  | { kind: 'turn-ended' }
  | { kind: 'setup-failed'; result: Extract<ProjectSetupResult, { ok: false }> }
  | { kind: 'turn-failed' }
  | { kind: 'turn-stopped' }
  | { kind: 'canceled' };

// The turn going quiet is the Start wait's deadline; the grace is the window the verdict that names why has to land in, because both backends drop streaming before pushing it (ONL-2294).
const START_VERDICT_GRACE_MS = 2_000;

export type FirstFramePlacer = (preview: PreviewClaim, signal?: AbortSignal) => Promise<FirstFrameAnswer>;

interface StartWaiter {
  resolve(outcome: StartOutcome): void;
  place: FirstFramePlacer;
  phase: { kind: 'waiting' } | { kind: 'placing'; controller: AbortController } | { kind: 'settled' };
  failure?: Extract<ProjectSetupResult, { ok: false }>;
}

interface SetupRecord {
  parked: number;
  streaming: boolean;
  isOpen: boolean;
  graceMs: number;
  grace?: ReturnType<typeof setTimeout>;
  starts: Set<StartWaiter>;
  idle: Set<() => void>;
  opening: Set<() => void>;
}

const records = new Map<string, SetupRecord>();

function recordFor(cwd: string): SetupRecord {
  const key = canonicalPath(cwd);
  let record = records.get(key);
  if (record === undefined) {
    record = { parked: 0, streaming: false, isOpen: false, graceMs: START_VERDICT_GRACE_MS, starts: new Set(), idle: new Set(), opening: new Set() };
    records.set(key, record);
  }
  return record;
}

// The grace belongs to the waiters it was armed for; a stale one would settle the next Start wait.
function clearGrace(record: SetupRecord): void {
  if (record.grace === undefined) return;
  clearTimeout(record.grace);
  record.grace = undefined;
}

function settle(record: SetupRecord, waiter: StartWaiter, outcome: StartOutcome): void {
  if (!record.starts.delete(waiter)) return;
  if (record.starts.size === 0) clearGrace(record);
  const phase = waiter.phase;
  waiter.phase = { kind: 'settled' };
  if (outcome.kind === 'canceled' && phase.kind === 'placing' && ![...record.starts].some((other) => other.phase === phase)) {
    phase.controller.abort();
  }
  waiter.resolve(outcome);
}

function armGrace(record: SetupRecord): void {
  clearGrace(record);
  const waiters = waitingStarts(record);
  if (waiters.length === 0) return;
  record.grace = setTimeout(() => {
    record.grace = undefined;
    // A parked permission or question is not a turn end: the agent may still report once answered.
    if (record.streaming || record.parked > 0) return;
    for (const waiter of waiters) settle(record, waiter, { kind: 'turn-stopped' });
  }, record.graceMs);
  record.grace.unref();
}

function waitingStarts(record: SetupRecord): StartWaiter[] {
  return [...record.starts].filter((waiter) => waiter.phase.kind === 'waiting');
}

// Placed here, not by the machine after it wakes: the agent's tool result waits on this, and the machine may be waiting on that turn to end (ONL-2424).
export async function noteSetupReport(cwd: string, preview: PreviewClaim, signal?: AbortSignal): Promise<FirstFrameAnswer> {
  if (signal?.aborted) return { kind: 'not-placed', reason: t('projectSetup.failure.canceled') };
  const record = recordFor(cwd);
  const waiters = waitingStarts(record);
  const first = waiters[0];
  if (!first) return { kind: 'no-setup' };
  clearGrace(record);
  const controller = new AbortController();
  const phase = { kind: 'placing', controller } as const;
  for (const waiter of waiters) waiter.phase = phase;
  const placementSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let frame: FirstFrameAnswer;
  try {
    frame = await first.place(preview, placementSignal);
  } catch (err) {
    logger.warn('first frame not authored', { error: err });
    frame = { kind: 'not-placed', reason: t('projectSetup.failure.placeError') };
  }
  if (placementSignal.aborted) frame = { kind: 'not-placed', reason: t('projectSetup.failure.canceled') };
  for (const waiter of waiters) settle(record, waiter, { kind: 'reported', preview, frame });
  return frame;
}

export async function observeSetupCommand(cwd: string, run: () => Promise<ProjectSetupResult>): Promise<ProjectSetupResult> {
  const record = records.get(canonicalPath(cwd));
  const waiters = record === undefined ? [] : waitingStarts(record);
  const result = await run();
  if (!result.ok) {
    for (const waiter of waiters) if (waiter.phase.kind === 'waiting') waiter.failure = result;
  }
  return result;
}

function goIdle(record: SetupRecord): void {
  record.streaming = false;
  const idle = [...record.idle];
  record.idle.clear();
  for (const waiter of idle) waiter();
}

export function noteSetupStreaming(cwd: string, isStreaming: boolean): void {
  const record = recordFor(cwd);
  if (isStreaming) {
    record.streaming = true;
    clearGrace(record);
    return;
  }
  goIdle(record);
  armGrace(record);
}

// A Stop, or a closed or superseded session, pushes no `turn.ended` the wait would hear. The turn is
// over whatever the runtime still reports: codex leaves `streaming` up after an interrupt it answers
// with nothing, and a Retry's first wait is for this session to be idle (ONL-3343).
export function noteSetupTurnStopped(cwd: string): void {
  const record = records.get(canonicalPath(cwd));
  if (record === undefined) return;
  goIdle(record);
  for (const waiter of waitingStarts(record)) settle(record, waiter, { kind: 'turn-stopped' });
}

export function noteSetupEvent(event: StudioEvent): void {
  if (event.cwd === undefined) return;
  if (event.type !== 'turn.ended') return;
  const record = recordFor(event.cwd);
  const failed = event.isError === true;
  if (!failed && record.parked > 0) return;
  for (const waiter of waitingStarts(record)) {
    settle(record, waiter, failed ? { kind: 'turn-failed' } : waiter.failure ? { kind: 'setup-failed', result: waiter.failure } : { kind: 'turn-ended' });
  }
}

export function noteSetupParked(cwd: string, delta: 1 | -1): void {
  const record = recordFor(cwd);
  record.parked = Math.max(0, record.parked + delta);
  // The grace that expired while this question was up settled nothing; the answer is when the turn is over again.
  if (record.parked === 0 && !record.streaming) armGrace(record);
}

export function isSessionStreaming(cwd: string): boolean {
  return recordFor(cwd).streaming;
}

export function awaitSessionIdle(cwd: string, token: CancelToken): Promise<'idle' | 'canceled'> {
  const record = recordFor(cwd);
  if (token.canceled) return Promise.resolve('canceled');
  if (!record.streaming) return Promise.resolve('idle');
  return new Promise((resolve) => {
    const waiter = (): void => {
      resolve('idle');
    };
    record.idle.add(waiter);
    void token.whenCanceled.then(() => {
      if (record.idle.delete(waiter)) resolve('canceled');
    });
  });
}

export type ProjectOpenOutcome = 'open' | 'canceled' | 'timed-out';

export function noteProjectOpen(cwd: string): void {
  const record = recordFor(cwd);
  record.isOpen = true;
  const opening = [...record.opening];
  record.opening.clear();
  for (const waiter of opening) waiter();
}

export function awaitProjectOpen(cwd: string, token: CancelToken, boundMs: number): Promise<ProjectOpenOutcome> {
  const record = recordFor(cwd);
  if (token.canceled) return Promise.resolve('canceled');
  if (record.isOpen) return Promise.resolve('open');
  return new Promise((resolve) => {
    const finish = (outcome: ProjectOpenOutcome): void => {
      if (!record.opening.delete(waiter)) return;
      clearTimeout(timer);
      resolve(outcome);
    };
    const waiter = (): void => {
      clearTimeout(timer);
      resolve('open');
    };
    const timer = setTimeout(() => finish('timed-out'), boundMs);
    record.opening.add(waiter);
    void token.whenCanceled.then(() => finish('canceled'));
  });
}

export function awaitStartOutcome(
  cwd: string,
  token: CancelToken,
  place: FirstFramePlacer,
  graceMs = START_VERDICT_GRACE_MS,
): Promise<StartOutcome> {
  const record = recordFor(cwd);
  if (token.canceled) return Promise.resolve({ kind: 'canceled' });
  record.graceMs = graceMs;
  return new Promise((resolve) => {
    const waiter: StartWaiter = { resolve, place, phase: { kind: 'waiting' } };
    record.starts.add(waiter);
    void token.whenCanceled.then(() => settle(record, waiter, { kind: 'canceled' }));
  });
}

// A record with a waiter stays: dropping it strands the promise the session's end would settle.
export function noteSetupTabClosed(cwd: string): void {
  const key = canonicalPath(cwd);
  const record = records.get(key);
  if (record === undefined || record.starts.size > 0 || record.idle.size > 0 || record.opening.size > 0) return;
  clearGrace(record);
  records.delete(key);
}

export function hasSetupRecord(cwd: string): boolean {
  return records.has(canonicalPath(cwd));
}

export function resetSetupSignals(): void {
  for (const record of records.values()) {
    for (const waiter of record.starts) settle(record, waiter, { kind: 'canceled' });
    clearGrace(record);
  }
  records.clear();
}
