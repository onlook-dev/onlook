import type { StudioEvent } from '@studio/events';
import { canonicalPath } from '../lib/canonical-path.js';
import { log } from '../log/index.js';
import { stateRoot } from '../state/root.js';
import type { SessionHarness } from './backend.js';
import { TranscriptClient } from './transcript-client.js';
import type { ImageSweep } from '../images/gc-worker.js';

const logger = log('transcripts');
let client: TranscriptClient | undefined;
const canonicalProjects = new Map<string, string>();
const projectGenerations = new Map<string, number>();
let writers = new WeakMap<readonly StudioEvent[], { cwd: string; generation: number }>();

function projectPath(cwd: string): string {
  const cached = canonicalProjects.get(cwd);
  if (cached !== undefined) return cached;
  const canonical = canonicalPath(cwd);
  canonicalProjects.set(cwd, canonical);
  return canonical;
}

function persistence(): TranscriptClient {
  if (client === undefined) {
    const source = import.meta.url.endsWith('.ts');
    const workerUrl = new URL(source ? './transcript-worker.ts' : './transcript-worker.js', import.meta.url);
    client = new TranscriptClient(stateRoot(), workerUrl, (error) => logger.error('transcript persistence failed', { error }));
  }
  return client;
}

/** The tests' reader, and the last synchronous one: a session restores through `restoredTranscript` (ONL-3441). */
export function readTranscript(cwd: string, harness: SessionHarness): StudioEvent[] {
  return persistence().read(projectPath(cwd), harness);
}

export function restoredTranscript(cwd: string, harness: SessionHarness): Promise<StudioEvent[]> {
  return persistence().readRestore(projectPath(cwd), harness);
}

export function answeredTranscripts(cwd: string): Promise<SessionHarness[]> {
  return persistence().answered(projectPath(cwd));
}

export function writeTranscript(cwd: string, harness: SessionHarness, events: readonly StudioEvent[], stored = 0): void {
  const path = projectPath(cwd);
  const generation = projectGenerations.get(path) ?? 0;
  const owner = writers.get(events);
  if (owner !== undefined && (owner.cwd !== path || owner.generation !== generation)) return;
  writers.set(events, { cwd: path, generation });
  persistence().write(path, harness, events, stored);
}

export function clearTranscript(cwd: string, harness: SessionHarness, continuingSource?: readonly StudioEvent[]): void {
  persistence().clear(projectPath(cwd), harness, continuingSource);
}

export function forgetProjectTranscripts(cwd: string): void {
  const path = projectPath(cwd);
  persistence().forget(path);
  projectGenerations.set(path, (projectGenerations.get(path) ?? 0) + 1);
}

export function reopenProjectTranscripts(cwd: string): void {
  client?.reopen(cwd);
  const path = canonicalPath(cwd);
  if (path !== cwd) client?.reopen(path);
  canonicalProjects.set(cwd, path);
}

/** The tests' reader for every Project at once; nothing in the app needs them all (ONL-3441). */
export function readAllTranscripts(): Record<string, StudioEvent[]> {
  return persistence().all();
}

export function transcriptRootsComplete(): boolean {
  return persistence().rootsComplete();
}

export function flushTranscripts(): Promise<void> {
  return client?.flush() ?? Promise.resolve();
}

export function collectImages(request: ImageSweep): Promise<void> {
  return persistence().collectImages(request);
}

export function releaseTranscript(cwd: string, harness: SessionHarness, source: readonly StudioEvent[]): Promise<void> {
  return client?.release(projectPath(cwd), harness, source) ?? Promise.resolve();
}

export function shutdownTranscripts(): Promise<void> {
  return client?.close() ?? Promise.resolve();
}

export function transcriptPersistenceStatus(): ReturnType<TranscriptClient['status']> {
  return client?.status() ?? { pendingProjects: 0, error: undefined, readOnlyProjects: [] };
}

export function resetTranscriptCache(): void {
  client?.reset();
  client = undefined;
  canonicalProjects.clear();
  projectGenerations.clear();
  writers = new WeakMap();
}
