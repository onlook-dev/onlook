import type { StudioEvent } from '@studio/events';
import { readFileSync } from 'node:fs';
import type { SessionHarness } from './backend.js';

/** Written out, not called out of the code under test: the saved file is held to a build without the journal (ONL-3441). */
export function readWithoutJournal(path: string, harness: SessionHarness = 'claude'): StudioEvent[] {
  const file = JSON.parse(readFileSync(path, 'utf8')) as { version: number; data: { cwd: string; byHarness: Record<string, StudioEvent[]> } };
  if (file.version > 1) throw new Error('a build without the journal refuses this file');
  return file.data.byHarness[harness] ?? [];
}
