import type { StudioEvent } from '@studio/events';
import type { MessagePort } from 'node:worker_threads';
import type { SessionHarness } from './backend.js';
import type { ImageSweep } from '../images/gc-worker.js';

export type TranscriptOperation =
  | { kind: 'collect-images'; request: ImageSweep }
  | { kind: 'read'; cwd: string; harness: SessionHarness }
  | { kind: 'answered'; cwd: string }
  | { kind: 'all' }
  | { kind: 'roots' }
  | { kind: 'patch'; cwd: string; harness: SessionHarness; start: number; events: StudioEvent[]; revision: number }
  | { kind: 'clear'; cwd: string; harness: SessionHarness }
  | { kind: 'forget'; cwd: string }
  | { kind: 'reopen'; cwd: string }
  | { kind: 'set-aside'; cwd: string }
  | { kind: 'flush' }
  | { kind: 'settle' };

export interface TranscriptRequest {
  id: number;
  operation: TranscriptOperation;
  port?: MessagePort;
  signal?: SharedArrayBuffer;
}

export type TranscriptReply =
  | { kind: 'reply'; id: number; ok: true; value: unknown }
  | { kind: 'reply'; id: number; ok: false; error: string }
  | { kind: 'persisted'; revisions: Record<string, number>; imageRoots: string[]; version: number }
  | ({ kind: 'inventory' } & TranscriptRoots)
  | { kind: 'failure'; error: string };

export interface TranscriptRoots {
  version: number;
  imageRoots: string[];
  rootsComplete: boolean;
}

export interface ProjectTranscripts {
  cwd: string;
  journalId?: string;
  byHarness: Partial<Record<SessionHarness, StudioEvent[]>>;
}

export function transcriptKey(cwd: string, harness: SessionHarness): string {
  return `${cwd}::${harness}`;
}

/** `text.start`, not `text.end`: a Claude turn can end with its last block never closed. */
export function hasAgentAnswer(events: readonly StudioEvent[]): boolean {
  return events.some((event) => event.type === 'text.start' || event.type === 'tool.start');
}
