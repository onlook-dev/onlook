import type { StudioEvent } from '@studio/events';
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isWindows } from '../env/platform.js';
import type { SessionHarness } from './backend.js';
import { isStoredHarness } from './harness.js';
import type { ProjectTranscripts } from './transcript-protocol.js';

export interface JournalTransaction {
  version: 1;
  cwd: string;
  journalId?: string;
  harness: SessionHarness;
  start: number;
  events: StudioEvent[];
}

export function readJournal(path: string, project: ProjectTranscripts): number {
  let bytes: Buffer;
  try { bytes = readFileSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  const end = bytes.lastIndexOf(10) + 1;
  for (const line of bytes.subarray(0, end).toString('utf8').split('\n')) {
    if (!line) continue;
    const record = JSON.parse(line) as JournalTransaction;
    if (record.version > 1) throw new Error('newer transcript journal is read-only');
    if (record.journalId !== project.journalId) continue;
    if (record.version !== 1 || record.cwd !== project.cwd || !isStoredHarness(record.harness) ||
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
  return end;
}

export function appendJournal(path: string, length: number, record: Omit<JournalTransaction, 'version'>): number {
  const bytes = Buffer.from(`${JSON.stringify({ version: 1, ...record })}\n`);
  const descriptor = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  try {
    let through = length;
    if (fstatSync(descriptor).size !== length) {
      const current = readFileSync(descriptor);
      const end = current.lastIndexOf(10) + 1;
      for (const line of current.subarray(0, end).toString('utf8').split('\n')) {
        if (line && (JSON.parse(line) as { version: number }).version > 1) throw new Error('newer transcript journal is read-only');
      }
      if (end !== length) {
        if (end !== length + bytes.length || !current.subarray(length, end).equals(bytes)) throw new Error('transcript journal changed before append');
        through = end;
      }
    }
    fchmodSync(descriptor, 0o600);
    ftruncateSync(descriptor, through);
    if (through === length) writeFileSync(descriptor, bytes, { flag: 'a' });
    fsyncSync(descriptor);
  } finally { closeSync(descriptor); }
  if (length === 0 && !isWindows()) {
    const directory = openSync(dirname(path), 'r');
    try { fsyncSync(directory); } finally { closeSync(directory); }
  }
  return length + bytes.length;
}

export function completedPrefix(events: readonly StudioEvent[], from: number): { through: number; events: StudioEvent[] } {
  const open = new Set<string>();
  const text = new Map<string, string>();
  const rows: StudioEvent[] = [];
  let through = from;
  let count = 0;
  for (let index = from; index < events.length; index += 1) {
    let event = events[index]!;
    if (event.type === 'text.start' || event.type === 'thinking.start') open.add(event.blockId);
    if (event.type === 'text.delta' || event.type === 'thinking.delta') {
      text.set(event.blockId, (text.get(event.blockId) ?? '') + event.delta);
      continue;
    }
    if (event.type === 'text.end' || event.type === 'thinking.end') {
      open.delete(event.blockId);
      event = { ...event, text: event.text || text.get(event.blockId) || '' };
      text.delete(event.blockId);
    }
    rows.push(event);
    if (open.size === 0) { through = index + 1; count = rows.length; }
  }
  rows.length = count;
  return { through, events: rows };
}

export function compactCompletedBlocks(events: readonly StudioEvent[]): StudioEvent[] {
  const rows: Array<StudioEvent | undefined> = [];
  const blocks = new Map<string, { indices: number[]; text: string }>();
  for (const event of events) {
    if (!('blockId' in event)) { rows.push(event); continue; }
    const key = `${event.sessionId}:${event.blockId}`;
    if (event.type === 'text.delta' || event.type === 'thinking.delta') {
      const block = blocks.get(key) ?? { indices: [], text: '' };
      block.indices.push(rows.length);
      block.text += event.delta;
      blocks.set(key, block);
    } else if (event.type === 'text.end' || event.type === 'thinking.end') {
      const block = blocks.get(key);
      if (block !== undefined) {
        for (const index of block.indices) rows[index] = undefined;
        rows.push({ ...event, text: event.text || block.text });
        blocks.delete(key);
        continue;
      }
    }
    rows.push(event);
  }
  return rows.filter((event): event is StudioEvent => event !== undefined);
}
