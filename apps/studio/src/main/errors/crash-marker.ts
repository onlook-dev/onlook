import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { eraseStateFile, readStateFile, writeStateFile, type StateFileFormat } from '../state/file.js';
import { stateRoot } from '../state/root.js';
import { readSwitch } from '../env/dev-switches.js';
import { ONBOARDING_SCREENS, isRecord } from '@studio/events';

const CONTEXT_EVENTS = ['onboarding_screen_shown', 'workspace_creation_flow', 'agent_setup_step', 'project_creation_failed', 'project_setup_failed', 'project_created', 'project_folder_refused', 'dead_end_shown'] as const;

interface RunningContext {
  last_event?: (typeof CONTEXT_EVENTS)[number];
  last_screen?: (typeof ONBOARDING_SCREENS)[number];
  during_workspace_creation?: boolean;
}

/** `at` is wall-clock and `uptimeSeconds` monotonic: an age taken across the two would count the machine's sleep (ONL-3795). */
interface RunningReading {
  at: number;
  uptimeSeconds: number;
  appMb?: number;
  peakMb?: number;
}

export interface RunningMarker {
  launchId: string;
  appVersion: string | null;
  startedAt?: number;
  seenAt?: number;
  packaged?: boolean;
  reading?: RunningReading;
  context?: RunningContext;
}

/** A marker that is present but unreadable is its own answer: collapsing it into `absent` reports a clean quit that never happened (ONL-3795). */
export type MarkerEvidence =
  | { kind: 'absent' }
  | { kind: 'unreadable' }
  | { kind: 'future' }
  | { kind: 'legacy'; marker: RunningMarker }
  | { kind: 'running'; marker: RunningMarker };

type Ownership = { phase: 'unclaimed' } | { phase: 'owned'; launchId: string } | { phase: 'released' };

let ownership: Ownership = { phase: 'unclaimed' };

const LAUNCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const APP_VERSION = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
const MAX_STAMP = 4_102_444_800_000;
const MAX_SECONDS = 31_536_000;
const MAX_MB = 1_048_576;

const stamp = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= MAX_STAMP ? value : undefined);
const bounded = (value: unknown, limit: number): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= limit ? value : undefined);

export function readMarkerEvidence(): MarkerEvidence {
  try {
    const text = readFileSync(runningMarkerPath(), 'utf8').trim();
    if (LAUNCH_ID.test(text)) return { kind: 'legacy', marker: { launchId: text, appVersion: null } };
    const file = readStateFile(runningMarkerPath(), 1);
    if (file.kind === 'missing') return { kind: 'absent' };
    if (file.kind === 'future') return { kind: 'future' };
    const marker = readBody(file.data);
    return marker === undefined ? { kind: 'unreadable' } : { kind: 'running', marker };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'absent' } : { kind: 'unreadable' };
  }
}

/** An identity field decides whether the marker reads at all; a fact that fails its bound is absent, which the classification reports as its own state. */
function readBody(data: unknown): RunningMarker | undefined {
  if (!isRecord(data)) return;
  if (typeof data['launchId'] !== 'string' || !LAUNCH_ID.test(data['launchId'])) return;
  const appVersion = data['appVersion'];
  if (typeof appVersion !== 'string' || appVersion.length > 80 || !APP_VERSION.test(appVersion)) return;
  const startedAt = stamp(data['startedAt']);
  const seenAt = stamp(data['seenAt']);
  const reading = readReading(data['reading']);
  const context = 'context' in data ? readContext(data['context']) : undefined;
  return {
    launchId: data['launchId'],
    appVersion,
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(seenAt === undefined ? {} : { seenAt }),
    ...(typeof data['packaged'] === 'boolean' ? { packaged: data['packaged'] } : {}),
    ...(reading === undefined ? {} : { reading }),
    ...(context === undefined ? {} : { context }),
  };
}

function readReading(value: unknown): RunningReading | undefined {
  if (!isRecord(value)) return;
  const at = stamp(value['at']);
  const uptimeSeconds = bounded(value['uptimeSeconds'], MAX_SECONDS);
  if (at === undefined || uptimeSeconds === undefined) return;
  const appMb = bounded(value['appMb'], MAX_MB);
  const peakMb = bounded(value['peakMb'], MAX_MB);
  return { at, uptimeSeconds, ...(appMb === undefined ? {} : { appMb }), ...(peakMb === undefined ? {} : { peakMb }) };
}

function readContext(value: unknown): RunningContext | undefined {
  if (!isRecord(value)) return;
  const context: RunningContext = {};
  if ('last_event' in value && CONTEXT_EVENTS.includes(value.last_event as (typeof CONTEXT_EVENTS)[number])) context.last_event = value.last_event as RunningContext['last_event'];
  if ('last_screen' in value && ONBOARDING_SCREENS.includes(value.last_screen as (typeof ONBOARDING_SCREENS)[number])) context.last_screen = value.last_screen as RunningContext['last_screen'];
  if ('during_workspace_creation' in value && typeof value.during_workspace_creation === 'boolean') context.during_workspace_creation = value.during_workspace_creation;
  return context;
}

/** Refuses unless this launch claimed the marker and still owns the one on disk: a write after the clear, or from a second instance, would fabricate a death row (ONL-3795). */
function writeOwnedMarker(change: (marker: RunningMarker) => RunningMarker | undefined, now: number, format: StateFileFormat = {}): boolean {
  if (ownership.phase !== 'owned') return false;
  const evidence = readMarkerEvidence();
  if (evidence.kind !== 'running' || evidence.marker.launchId !== ownership.launchId) return false;
  const next = change(evidence.marker);
  if (next === undefined) return false;
  try {
    return writeStateFile(runningMarkerPath(), 1, { ...next, seenAt: now }, format);
  } catch {
    return false;
  }
}

export function updateRunningContext(event: string, properties: object, now: number = Date.now()): void {
  if (!ownsRunningMarker() || !CONTEXT_EVENTS.includes(event as (typeof CONTEXT_EVENTS)[number])) return;
  writeOwnedMarker((marker) => {
    const context: RunningContext = { ...marker.context, last_event: event as (typeof CONTEXT_EVENTS)[number] };
    if (event === 'onboarding_screen_shown' && 'screen' in properties && ONBOARDING_SCREENS.includes(properties.screen as (typeof ONBOARDING_SCREENS)[number])) {
      context.last_screen = properties.screen as RunningContext['last_screen'];
      context.during_workspace_creation = false;
    }
    if (event === 'workspace_creation_flow' && 'outcome' in properties) context.during_workspace_creation = properties.outcome === 'started';
    if (event === 'project_created' || event === 'project_creation_failed' || event === 'project_setup_failed' || event === 'project_folder_refused') context.during_workspace_creation = false;
    if (context.last_event === marker.context?.last_event && context.last_screen === marker.context?.last_screen && context.during_workspace_creation === marker.context?.during_workspace_creation) return;
    return { ...marker, context };
  }, now);
}

/** The claim's write flushes, because crash detection depends on the marker existing at all; a reading is refreshed every sampler window, and a lost one costs an older figure, which `reading_age_seconds` already reports (ONL-3795). */
export function recordRunningReading(reading: { uptimeSeconds: number; appMb?: number }, now: number = Date.now()): void {
  if (!ownsRunningMarker()) return;
  writeOwnedMarker((marker) => {
    const peak = [marker.reading?.peakMb, reading.appMb].filter((value) => value !== undefined);
    return {
      ...marker,
      reading: {
        at: now,
        uptimeSeconds: Math.min(MAX_SECONDS, Math.max(0, Math.round(reading.uptimeSeconds))),
        ...(reading.appMb === undefined ? {} : { appMb: reading.appMb }),
        ...(peak.length === 0 ? {} : { peakMb: Math.max(...peak) }),
      },
    };
  }, now, { durable: false });
}

export function readRunningContext(): RunningMarker['context'] {
  return ownsRunningMarker() ? markerOf(readMarkerEvidence())?.context : undefined;
}

export function runningMarkerPath(): string {
  return join(stateRoot(), 'running');
}

// The single-instance lock is bypassed under `AGENT_HEADLESS`; a drive without its own `STUDIO_STATE_ROOT` would claim the real user's marker (ONL-2343).
export function ownsRunningMarker(env?: NodeJS.ProcessEnv): boolean {
  return readSwitch('stateRoot', env) !== undefined || readSwitch('agentHeadless', env) === undefined;
}

export interface LaunchBuild {
  appVersion: string;
  packaged: boolean;
}

export function claimRunningMarker(launchId: string, build: LaunchBuild, now: number = Date.now()): MarkerEvidence {
  const existing = readMarkerEvidence();
  try {
    writeStateFile(runningMarkerPath(), 1, { launchId, ...build, startedAt: now, seenAt: now });
  } catch {
    // An unwritable state root: nothing else writes either.
  }
  ownership = { phase: 'owned', launchId };
  return markerOf(existing)?.launchId === launchId ? { kind: 'absent' } : existing;
}

export interface TrackedLaunch {
  previous: RunningMarker | undefined;
  evidence: MarkerEvidence;
  clear(): void;
}

export function trackRunningLaunch(build: LaunchBuild, launchId: string = randomUUID()): TrackedLaunch | undefined {
  if (!ownsRunningMarker()) return;
  const evidence = claimRunningMarker(launchId, build);
  return { previous: markerOf(evidence), evidence, clear: () => clearRunningMarker(launchId) };
}

/** The one definition of a readable marker, so onboarding recovery and the crash report cannot drift apart on it (ONL-3795). */
function markerOf(evidence: MarkerEvidence): RunningMarker | undefined {
  return evidence.kind === 'running' || evidence.kind === 'legacy' ? evidence.marker : undefined;
}

export function clearRunningMarker(launchId: string): void {
  if (ownership.phase !== 'owned' || ownership.launchId !== launchId) return;
  ownership = { phase: 'released' };
  try {
    if (markerOf(readMarkerEvidence())?.launchId !== launchId) return;
    eraseStateFile(runningMarkerPath(), 1);
  } catch {
    // Already gone.
  }
}

export function resetCrashMarkerForTesting(): void {
  ownership = { phase: 'unclaimed' };
}
