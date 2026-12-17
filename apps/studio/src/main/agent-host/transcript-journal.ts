import type { StudioEvent } from '@studio/events';
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { isWindows } from '../env/platform.js';
import type { SessionHarness } from './backend.js';
import { isStoredHarness } from './harness.js';
import type { ProjectTranscripts } from './transcript-protocol.js';
import { decodeChatEvent, encodeChatEvent, type StoredChatEvent } from './chat-attachment-storage.js';

export interface JournalTransaction {
  version: 1;
  cwd: string;
  journalId?: string;
  harness: SessionHarness;
  start: number;
  events: StudioEvent[];
}

export function readJournal(path: string, project: ProjectTranscripts, onLegacy?: () => void): number {
  let bytes: Buffer;
  try { bytes = readFileSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  const end = bytes.lastIndexOf(10) + 1;
  for (const line of bytes.subarray(0, end).toString('utf8').split('\n')) {
    if (!line) continue;
    const record = JSON.parse(line) as Omit<JournalTransaction, 'events'> & { events: StoredChatEvent[] };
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
    for (const event of record.events) current.push(decodeChatEvent(event, onLegacy));
    project.byHarness[record.harness] = current;
  }
  return end;
}

export function appendJournal(path: string, length: number, record: Omit<JournalTransaction, 'version'>): number {
  const bytes = Buffer.from(`${JSON.stringify({ version: 1, ...record, events: record.events.map(encodeChatEvent) })}\n`);
  // Not O_APPEND: Windows refuses to truncate an append-only handle (ONL-3519).
  const descriptor = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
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
    if (through === length) {
      for (let written = 0; written < bytes.length;) {
        written += writeSync(descriptor, bytes, written, bytes.length - written, through + written);
      }
    }
    fsyncSync(descriptor);
  } finally { closeSync(descriptor); }
  if (length === 0 && !isWindows()) {
    const directory = openSync(dirname(path), 'r');
    try { fsyncSync(directory); } finally { closeSync(directory); }
  }
  return length + bytes.length;
}

export interface CompletedRows {
  /** How far the events were consumed into settled rows; a row after it can still move (ONL-3441). */
  through: number;
  /** Rows nothing can move: the chat's own durable prefix. */
  events: StudioEvent[];
  /** The rows to write along with them, so a completed row is durable while a block above it is open. */
  provisional: StudioEvent[];
  /** How many of those are completed rows rather than an open block's own text. */
  stranded: number;
}

export function completedPrefix(events: readonly StudioEvent[], from: number): CompletedRows {
  const open = new Map<string, { start: StudioEvent; text: string }>();
  const rows: StudioEvent[] = [];
  let through = from;
  let count = 0;
  let lastSeq = 0;
  for (let index = from; index < events.length; index += 1) {
    let event = events[index]!;
    lastSeq = Math.max(lastSeq, event.seq);
    if (event.type === 'text.start' || event.type === 'thinking.start') open.set(event.blockId, { start: event, text: '' });
    if (event.type === 'text.delta' || event.type === 'thinking.delta') {
      const block = open.get(event.blockId);
      if (block !== undefined) block.text += event.delta;
      continue;
    }
    if (event.type === 'text.end' || event.type === 'thinking.end') {
      const block = open.get(event.blockId);
      event = { ...event, text: event.text || block?.text || '' };
      open.delete(event.blockId);
    }
    rows.push(event);
    if (open.size === 0) { through = index + 1; count = rows.length; }
  }
  const provisional = rows.slice(count);
  // An open block's own start row sits here too, and it is no more durable than its chunks (ONL-3441).
  const stranded = provisional.length - open.size;
  if (stranded === 0) {
    // Nothing behind them to make durable, so the open blocks stay where their chunks are.
    provisional.length = 0;
  } else {
    // Each open block's text as a finished row, so the rows behind it keep the order they settle in.
    for (const [blockId, block] of open) {
      provisional.push({
        type: block.start.type === 'thinking.start' ? 'thinking.end' : 'text.end',
        blockId,
        text: block.text,
        sessionId: block.start.sessionId,
        ...(block.start.cwd === undefined ? {} : { cwd: block.start.cwd }),
        ...(block.start.eventId === undefined ? {} : { eventId: `${block.start.eventId}-held` }),
        seq: ++lastSeq,
        ts: block.start.ts,
      } as StudioEvent);
    }
  }
  rows.length = count;
  return { through, events: rows, provisional, stranded };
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
