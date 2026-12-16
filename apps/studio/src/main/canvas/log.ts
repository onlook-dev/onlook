import type { CanvasOpEntry } from '@studio/events';
import { constants, readFileSync } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { decodeStateFile } from '../state/file.js';
import { createLatestWriter } from '../state/latest-writer.js';
import { writeAtomicFileAsync } from '../fs-atomic.js';
import { log } from '../log/index.js';
import { decodeSampleNode, encodeSampleNode, mapStoredCanvasEntry } from './sample-storage.js';

const logger = log('canvas');
const stampOf = (info: { ino: number; size: number; mtimeMs: number; ctimeMs: number }): string => `${String(info.ino)}:${String(info.size)}:${String(info.mtimeMs)}:${String(info.ctimeMs)}`;

const CANVAS_HISTORY_VERSION = 1;
export const CANVAS_UNDO_MAX_ENTRIES = 1_000;
export const CANVAS_HISTORY_MAX_ENTRIES = 5_000;

export function trimCanvasHistory(entries: CanvasOpEntry[], limit: number): void {
  let start = 0;
  while (entries.length - start > limit) {
    const batchId = entries[start]?.batchId;
    start += 1;
    if (batchId !== undefined) {
      while (start < entries.length && entries[start]?.batchId === batchId) start += 1;
    }
  }
  if (start > 0) entries.splice(0, start);
}

function isEntry(value: unknown): value is CanvasOpEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Partial<CanvasOpEntry>;
  return (
    typeof entry.revision === 'number' &&
    typeof entry.at === 'string' &&
    (entry.author === 'user' || entry.author === 'agent' || entry.author === 'system') &&
    typeof entry.op === 'object' &&
    entry.op !== null &&
    typeof (entry.op as { type?: unknown }).type === 'string' &&
    typeof entry.prior === 'object' &&
    entry.prior !== null
  );
}

type DecodedLog = { version: number; entries: CanvasOpEntry[]; rewrite: boolean; count: number; migrationEntries?: CanvasOpEntry[] };

const header = `${JSON.stringify({ version: CANVAS_HISTORY_VERSION, format: 'canvas-history' })}\n`;

function linesOf(entries: CanvasOpEntry[]): string {
  const lines: string[] = [];
  let start = 0;
  while (start < entries.length) {
    const entry = entries[start]!;
    let end = start + 1;
    if (entry.batchId !== undefined) {
      while (end < entries.length && entries[end]?.batchId === entry.batchId) end += 1;
    }
    const record = entry.batchId === undefined
      ? mapStoredCanvasEntry(entry, encodeSampleNode)
      : entries.slice(start, end).map((item) => mapStoredCanvasEntry(item, encodeSampleNode));
    lines.push(`${JSON.stringify(record)}\n`);
    start = end;
  }
  return lines.join('');
}

function isLogRecord(value: unknown): value is CanvasOpEntry | CanvasOpEntry[] {
  return isEntry(value) || (Array.isArray(value) && value.length > 0 && value.every(isEntry) &&
    typeof value[0]?.batchId === 'string' && value.every((entry) => entry.batchId === value[0]?.batchId));
}

function decodeEntries(version: number, stored: CanvasOpEntry[], rewrite: boolean): DecodedLog {
  let migrateSamples = false;
  const entries = stored.map((entry) => {
    if (!migrateSamples) migrateSamples = mapStoredCanvasEntry(entry, encodeSampleNode) !== entry;
    return mapStoredCanvasEntry(entry, decodeSampleNode) as CanvasOpEntry;
  });
  const count = entries.length;
  const retained = migrateSamples ? [...entries] : entries;
  trimCanvasHistory(retained, CANVAS_HISTORY_MAX_ENTRIES);
  return { version, entries: retained, rewrite: rewrite || migrateSamples, count, ...(migrateSamples ? { migrationEntries: entries } : {}) };
}

function decodeLog(raw: string): DecodedLog {
  const firstEnd = raw.indexOf('\n');
  let first: { version?: number; format?: string } | undefined;
  try { first = JSON.parse(firstEnd < 0 ? raw : raw.slice(0, firstEnd)) as typeof first; } catch {}
  if (first?.format === 'canvas-history' && typeof first.version === 'number') {
    if (first.version > CANVAS_HISTORY_VERSION) return decodeEntries(first.version, [], false);
    if (firstEnd < 0) throw new SyntaxError('history header is incomplete');
    const lines = raw.slice(firstEnd + 1).split('\n');
    const tail = lines.pop();
    const records: unknown[] = lines.map((line) => JSON.parse(line) as unknown);
    if (!records.every(isLogRecord)) throw new SyntaxError('history contains an invalid entry or batch');
    return decodeEntries(first.version, records.flat(), tail !== '' || first.version !== CANVAS_HISTORY_VERSION);
  }
  const saved = decodeStateFile(JSON.parse(raw) as unknown, CANVAS_HISTORY_VERSION);
  if (saved.kind === 'future') return decodeEntries(saved.version, [], false);
  const inline = decodeStateFile(saved.data, CANVAS_HISTORY_VERSION, { inline: true });
  if (inline.kind === 'future') return decodeEntries(inline.version, [], false);
  if (!Array.isArray(saved.data) || !saved.data.every(isEntry)) throw new SyntaxError('history is not an array of entries');
  return decodeEntries(saved.version, saved.data, true);
}

export function canWriteCanvasLog(path: string): boolean {
  try { return decodeLog(readFileSync(path, 'utf8')).version <= CANVAS_HISTORY_VERSION; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return true;
    return false;
  }
}

export function readCanvasLog(path: string): CanvasOpEntry[] {
  try { return decodeLog(readFileSync(path, 'utf8')).entries; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.error('op log could not be read; history starts empty', { path, error });
    return [];
  }
}

export function createCanvasLog(path: string, writable: () => Promise<boolean> = async () => true) {
  let loaded: { stamp: string; saved: DecodedLog } | undefined;
  async function load(): Promise<DecodedLog> {
    try {
      const stamp = stampOf(await stat(path));
      if (loaded?.stamp === stamp) return loaded.saved;
      const saved = decodeLog(await readFile(path, 'utf8'));
      loaded = { stamp, saved };
      return saved;
    } catch (error) {
      loaded = undefined;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      return decodeEntries(CANVAS_HISTORY_VERSION, [], true);
    }
  }
  const writer = createLatestWriter<CanvasOpEntry[]>(async (entries, signal) => {
    if (!await writable()) return;
    const saved = await load();
    if (saved.version > CANVAS_HISTORY_VERSION) return;
    if (entries.length === 0) {
      if (saved.migrationEntries === undefined) return;
      await writeAtomicFileAsync(path, header + linesOf(saved.migrationEntries), { signal });
    } else if (saved.rewrite || saved.count + entries.length >= CANVAS_HISTORY_MAX_ENTRIES + 1_000) {
      const next = [...saved.entries, ...entries];
      trimCanvasHistory(next, CANVAS_HISTORY_MAX_ENTRIES);
      await writeAtomicFileAsync(path, header + linesOf(next), { signal });
      saved.count = next.length;
      saved.entries = next;
    } else {
      signal.throwIfAborted();
      try {
        const file = await open(path, constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW);
        try {
          signal.throwIfAborted();
          await file.writeFile(linesOf(entries), { signal });
        } finally {
          await file.close();
        }
      } catch (error) {
        saved.rewrite = true;
        throw error;
      }
      saved.count += entries.length;
      for (const entry of entries) saved.entries.push(entry);
      trimCanvasHistory(saved.entries, CANVAS_HISTORY_MAX_ENTRIES);
    }
    saved.rewrite = false;
    delete saved.migrationEntries;
    loaded = { stamp: stampOf(await stat(path)), saved };
  }, (before, next) => {
    for (const entry of next) before.push(entry);
    return before;
  });
  return {
    append: (entries: CanvasOpEntry[]): Promise<void> => entries.length === 0 ? Promise.resolve() : writer.enqueue([...entries]),
    flush: () => writer.flush(),
    cancel: () => writer.cancel(),
    async read(): Promise<CanvasOpEntry[]> {
      await writer.flush();
      const saved = await load();
      if (saved.migrationEntries !== undefined) {
        try {
          await writer.enqueue([]);
        } catch (error) {
          logger.error('op log migration could not be saved', { path, error });
          return [...saved.entries];
        }
        return [...(await load()).entries];
      }
      return [...saved.entries];
    },
  };
}

export async function appendCanvasLog(path: string, entries: CanvasOpEntry[]): Promise<void> {
  await createCanvasLog(path).append(entries);
}
