import type { CanvasOpEntry } from '@studio/events';
import { constants, readFileSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { decodeStateFile } from '../state/file.js';
import { createLatestWriter } from '../state/latest-writer.js';
import { writeAtomicFileAsync } from '../fs-atomic.js';
import { log } from '../log/index.js';

const logger = log('canvas');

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

type DecodedLog = { version: number; entries: CanvasOpEntry[]; rewrite: boolean; count: number };

const header = `${JSON.stringify({ version: CANVAS_HISTORY_VERSION, format: 'canvas-history' })}\n`;
const linesOf = (entries: CanvasOpEntry[]): string => entries.map((entry) => `${JSON.stringify(entry)}\n`).join('');

function decodeLog(raw: string): DecodedLog {
  const firstEnd = raw.indexOf('\n');
  let first: { version?: number; format?: string } | undefined;
  try { first = JSON.parse(firstEnd < 0 ? raw : raw.slice(0, firstEnd)) as typeof first; } catch {}
  if (first?.format === 'canvas-history' && typeof first.version === 'number') {
    if (first.version > CANVAS_HISTORY_VERSION) return { version: first.version, entries: [], rewrite: false, count: 0 };
    if (firstEnd < 0) throw new SyntaxError('history header is incomplete');
    const lines = raw.slice(firstEnd + 1).split('\n');
    const tail = lines.pop();
    const entries: unknown[] = lines.map((line) => JSON.parse(line) as unknown);
    if (!entries.every(isEntry)) throw new SyntaxError('history contains an invalid entry');
    const count = entries.length;
    trimCanvasHistory(entries, CANVAS_HISTORY_MAX_ENTRIES);
    return { version: first.version, entries, rewrite: tail !== '' || first.version !== CANVAS_HISTORY_VERSION, count };
  }
  const saved = decodeStateFile(JSON.parse(raw) as unknown, CANVAS_HISTORY_VERSION);
  if (saved.kind === 'future') return { version: saved.version, entries: [], rewrite: false, count: 0 };
  if (!Array.isArray(saved.data) || !saved.data.every(isEntry)) throw new SyntaxError('history is not an array of entries');
  trimCanvasHistory(saved.data, CANVAS_HISTORY_MAX_ENTRIES);
  return { version: saved.version, entries: saved.data, rewrite: true, count: saved.data.length };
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
  let loaded: Promise<DecodedLog> | undefined;
  const load = (): Promise<DecodedLog> => loaded ??= readFile(path, 'utf8').then(decodeLog).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) {
      loaded = undefined;
      throw error;
    }
    return { version: CANVAS_HISTORY_VERSION, entries: [], rewrite: true, count: 0 };
  });
  const writer = createLatestWriter<CanvasOpEntry[]>(async (entries, signal) => {
    if (!await writable()) return;
    const saved = await load();
    if (saved.version > CANVAS_HISTORY_VERSION) return;
    const next = [...saved.entries, ...entries];
    trimCanvasHistory(next, CANVAS_HISTORY_MAX_ENTRIES);
    if (saved.rewrite || saved.count + entries.length >= CANVAS_HISTORY_MAX_ENTRIES + 1_000) {
      await writeAtomicFileAsync(path, header + linesOf(next), { durable: false, signal });
      saved.count = next.length;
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
    }
    saved.entries = next;
    saved.rewrite = false;
  }, (before, next) => [...before, ...next]);
  return {
    append: (entries: CanvasOpEntry[]): Promise<void> => entries.length === 0 ? Promise.resolve() : writer.enqueue(entries),
    flush: () => writer.flush(),
    cancel: () => writer.cancel(),
    async read(): Promise<CanvasOpEntry[]> {
      await writer.flush();
      return [...(await load()).entries];
    },
  };
}

export async function appendCanvasLog(path: string, entries: CanvasOpEntry[]): Promise<void> {
  await createCanvasLog(path).append(entries);
}
