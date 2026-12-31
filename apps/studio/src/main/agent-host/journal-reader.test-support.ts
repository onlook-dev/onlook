import type { StudioEvent } from '@studio/events';
import { readFileSync } from 'node:fs';
import type { SessionHarness } from './backend.js';

interface Saved { cwd: string; journalId?: string; byHarness: Partial<Record<SessionHarness, StudioEvent[]>> }

/** Onlook 2.5.3's own journal reader, copied, so a chat saved here is held to what that build can open (ONL-3797). */
export function readWith253(path: string, harness: SessionHarness = 'claude'): StudioEvent[] {
  const project = (JSON.parse(readFileSync(path, 'utf8')) as { data: Saved }).data;
  let bytes: Buffer;
  try { bytes = readFileSync(`${path}l`); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return project.byHarness[harness] ?? [];
    throw error;
  }
  const end = bytes.lastIndexOf(10) + 1;
  for (const line of bytes.subarray(0, end).toString('utf8').split('\n')) {
    if (!line) continue;
    const record = JSON.parse(line) as { version: number; cwd: string; journalId?: string; harness: SessionHarness; start: number; events: StudioEvent[] };
    if (record.version > 1) throw new Error('newer transcript journal is read-only');
    if (record.journalId !== project.journalId) continue;
    if (record.version !== 1 || record.cwd !== project.cwd || !['claude', 'appserver'].includes(record.harness) ||
      !Number.isInteger(record.start) || record.start < 0 || !Array.isArray(record.events) ||
      !record.events.every(event => event !== null && typeof event === 'object' && typeof event.seq === 'number' && typeof event.type === 'string')) {
      throw new Error('invalid transcript journal');
    }
    const current = project.byHarness[record.harness] ?? [];
    if (record.start > current.length) throw new Error('transcript journal is out of sequence');
    current.length = record.start;
    for (const event of record.events) current.push(event);
    project.byHarness[record.harness] = current;
  }
  return project.byHarness[harness] ?? [];
}
