import type { StudioEvent } from '@studio/events';
import { readFileSync } from 'node:fs';
import type { SessionHarness } from './backend.js';

/**
 * The reader a build that knows nothing of the journal has: version one, `cwd` and `byHarness`,
 * every other field ignored. Written out here so the saved file is held to it, not to this code.
 */
export function readWithoutJournal(path: string, harness: SessionHarness = 'claude'): StudioEvent[] {
  const file = JSON.parse(readFileSync(path, 'utf8')) as { version: number; data: { cwd: string; byHarness: Record<string, StudioEvent[]> } };
  if (file.version > 1) throw new Error('a build without the journal refuses this file');
  return file.data.byHarness[harness] ?? [];
}
