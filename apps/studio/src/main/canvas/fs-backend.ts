import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { open, readFile, rename, stat } from 'node:fs/promises';
import type { CanvasDoc, CanvasDocId } from '@studio/events';
import { removeAbandonedAtomicFiles, removeAtomicFile, writeAtomicFileAsync } from '../fs-atomic.js';
import { decodeStateFile, encodeStateFile, readStateFile } from '../state/file.js';
import type { CanvasDocumentStore } from './adapter.js';
import { canvasDir, canvasDocPath, canvasLogPath } from './dir.js';
import { CANVAS_SCHEMA_VERSION, emptyCanvasDoc } from './document.js';
import { canWriteCanvasLog, createCanvasLog } from './log.js';
import { decodeSampleNode, encodeSampleNode, mapStoredCanvasNodes } from './sample-storage.js';
import { removeThumbnail } from './thumbnail/store.js';
import { log } from '../log/index.js';

const logger = log('canvas');
const stampOf = (info: { ino: number; size: number; mtimeMs: number; ctimeMs: number }): string => `${String(info.ino)}:${String(info.size)}:${String(info.mtimeMs)}:${String(info.ctimeMs)}`;

export { canvasDir, canvasDocPath, canvasLogPath } from './dir.js';

function readDocumentFile(docId: CanvasDocId): ReturnType<typeof readStateFile> {
  return checkInlineVersion(readStateFile(canvasDocPath(docId), CANVAS_SCHEMA_VERSION));
}

function checkInlineVersion(saved: ReturnType<typeof readStateFile>): ReturnType<typeof readStateFile> {
  if (saved.kind !== 'data') return saved;
  const inline = decodeStateFile(saved.data, CANVAS_SCHEMA_VERSION, { inline: true, versionKey: 'schemaVersion' });
  return inline.kind === 'future' ? inline : saved;
}

function canWriteDocumentFile(docId: CanvasDocId): boolean {
  try {
    return readDocumentFile(docId).kind !== 'future';
  } catch (error) {
    if (error instanceof SyntaxError) return true;
    throw error;
  }
}

export function canDeleteCanvasDocFiles(docId: CanvasDocId): boolean {
  try {
    return canWriteDocumentFile(docId) && canWriteCanvasLog(canvasLogPath(docId));
  } catch {
    return false;
  }
}

export function deleteCanvasDocFiles(docId: CanvasDocId): boolean {
  if (!canDeleteCanvasDocFiles(docId)) return false;
  removeAtomicFile(canvasDocPath(docId));
  removeAtomicFile(canvasLogPath(docId));
  removeThumbnail(docId);
  return true;
}

type StoredCanvasDoc = Omit<CanvasDoc, 'nodes'> & { nodes: Record<string, unknown> };

function checkDoc(value: unknown, docId: CanvasDocId): StoredCanvasDoc {
  const doc = value as Partial<StoredCanvasDoc> | null;
  if (typeof doc !== 'object' || doc === null) throw new Error('document must be a record');
  if (doc.schemaVersion !== CANVAS_SCHEMA_VERSION) {
    throw new Error(`document carries schema ${JSON.stringify(doc.schemaVersion)}`);
  }
  if (doc.docId !== docId) throw new Error(`document claims id ${JSON.stringify(doc.docId)}`);
  if (typeof doc.revision !== 'number' || !Number.isFinite(doc.revision)) {
    throw new Error('document revision must be finite');
  }
  if (typeof doc.nodes !== 'object' || doc.nodes === null || Array.isArray(doc.nodes)) {
    throw new Error('document nodes must be an id-keyed record');
  }
  return doc as StoredCanvasDoc;
}

/** No v0 file ever shipped; the arm keeps migrate-on-read and its write-back exercised. */
function migrateDoc(data: unknown, fromVersion: number, docId: CanvasDocId): StoredCanvasDoc {
  if (fromVersion !== 0) throw new Error(`no migration from version ${String(fromVersion)}`);
  if (typeof data !== 'object' || data === null) throw new Error('v0 document must be a record');
  return checkDoc({ ...data, schemaVersion: CANVAS_SCHEMA_VERSION }, docId);
}

export function readExistingCanvasDoc(docId: CanvasDocId): CanvasDoc {
  const saved = readDocumentFile(docId);
  return decodeCanvasDoc(existingCanvasDoc(saved, docId));
}

function existingCanvasDoc(saved: ReturnType<typeof readStateFile>, docId: CanvasDocId): StoredCanvasDoc {
  if (saved.kind !== 'data') throw new Error('document is absent or belongs to a newer build');
  return saved.version === CANVAS_SCHEMA_VERSION ? checkDoc(saved.data, docId) : migrateDoc(saved.data, saved.version, docId);
}

function decodeCanvasDoc(stored: StoredCanvasDoc): CanvasDoc {
  const nodes = mapStoredCanvasNodes(stored.nodes, decodeSampleNode);
  return (nodes === stored.nodes ? stored : { ...stored, nodes }) as CanvasDoc;
}

export async function readSmallExistingCanvasDoc(docId: CanvasDocId): Promise<CanvasDoc> {
  const file = await open(canvasDocPath(docId), 'r');
  try {
    const buffer = Buffer.alloc(65_537);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 65_536) throw new Error('canvas is too large to prepare in the background');
    const saved = checkInlineVersion(decodeStateFile(JSON.parse(buffer.toString('utf8', 0, bytesRead)) as unknown, CANVAS_SCHEMA_VERSION));
    return decodeCanvasDoc(existingCanvasDoc(saved, docId));
  } finally {
    await file.close();
  }
}

/** Set aside, never deleted: the bytes are the evidence. */
async function quarantine(path: string, why: string): Promise<void> {
  const aside = `${path}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try {
    await rename(path, aside);
    logger.error('document set aside; minting fresh', { path, why, aside });
  } catch (err) {
    logger.error('document could not be set aside', { path, why, error: err });
  }
}

export function createFsDocumentStore(): CanvasDocumentStore {
  const guards = new Map<string, { stamp: string; writable: boolean }>();
  const histories = new Map<string, ReturnType<typeof createCanvasLog>>();
  const history = (docId: CanvasDocId): ReturnType<typeof createCanvasLog> => {
    const path = canvasLogPath(docId);
    let owner = histories.get(path);
    if (owner === undefined) {
      owner = createCanvasLog(path, () => writable(docId));
      histories.set(path, owner);
    }
    return owner;
  };
  async function readDocument(docId: CanvasDocId): Promise<ReturnType<typeof readStateFile>> {
    const path = canvasDocPath(docId);
    let raw: string;
    let stamp: string;
    try {
      stamp = stampOf(await stat(path));
      raw = await readFile(path, 'utf8');
    } catch (error) {
      guards.delete(path);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
      throw error;
    }
    const saved = checkInlineVersion(decodeStateFile(JSON.parse(raw) as unknown, CANVAS_SCHEMA_VERSION));
    guards.set(path, { stamp, writable: saved.kind !== 'future' });
    return saved;
  }
  async function writable(docId: CanvasDocId): Promise<boolean> {
    const path = canvasDocPath(docId);
    try {
      const stamp = stampOf(await stat(path));
      const guard = guards.get(path);
      if (guard?.stamp === stamp) return guard.writable;
      return (await readDocument(docId)).kind !== 'future';
    } catch (error) {
      guards.delete(path);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return true;
      throw error;
    }
  }
  async function writeDocument(doc: StoredCanvasDoc, signal?: AbortSignal): Promise<void> {
    if (!await writable(doc.docId)) throw new Error('document belongs to a newer build; refusing to persist');
    signal?.throwIfAborted();
    const path = canvasDocPath(doc.docId);
    await writeAtomicFileAsync(path, encodeStateFile(CANVAS_SCHEMA_VERSION, doc), { signal });
    guards.set(path, { stamp: stampOf(await stat(path)), writable: true });
  }
  function persist(doc: CanvasDoc, signal?: AbortSignal): Promise<void> {
    return writeDocument({ ...doc, nodes: mapStoredCanvasNodes(doc.nodes, encodeSampleNode) }, signal);
  }
  return {
    async load(docId) {
      const path = canvasDocPath(docId);
      try {
        await removeAbandonedAtomicFiles(canvasDir(), [basename(path), basename(canvasLogPath(docId))]);
      } catch (error) {
        logger.error('abandoned document writes could not be removed', { doc_id: docId, error });
      }
      let saved: ReturnType<typeof readStateFile>;
      try {
        saved = await readDocument(docId);
      } catch (err) {
        if (err instanceof SyntaxError) {
          await quarantine(path, `could not be read (${String(err)})`);
          return { outcome: 'recovered', doc: emptyCanvasDoc(randomUUID()) };
        }
        // Not absent: `fresh` under this id would let the next persist overwrite bytes never read.
        logger.error('document could not be read; leaving it in place and minting fresh', { path, error: err });
        return { outcome: 'recovered', doc: emptyCanvasDoc(randomUUID()) };
      }

      if (saved.kind === 'missing') return { outcome: 'fresh', doc: emptyCanvasDoc(docId) };
      if (saved.kind === 'future') return { outcome: 'existing', doc: emptyCanvasDoc(docId) };

      try {
        const stored = existingCanvasDoc(saved, docId);
        const nodes = mapStoredCanvasNodes(stored.nodes, encodeSampleNode);
        if (saved.version !== CANVAS_SCHEMA_VERSION || nodes !== stored.nodes) {
          try {
            await writeDocument({ ...stored, nodes });
          } catch (err) {
            logger.error('migration could not be saved', { path, error: err });
          }
        }
        return { outcome: 'existing', doc: decodeCanvasDoc(stored) };
      } catch (err) {
        await quarantine(path, `could not be read (${String(err)})`);
        return { outcome: 'recovered', doc: emptyCanvasDoc(randomUUID()) };
      }
    },

    persist,

    discard() {
      const flushes: Promise<void>[] = [];
      for (const owner of histories.values()) {
        owner.cancel();
        flushes.push(owner.flush().catch(() => {}));
      }
      histories.clear();
      return Promise.all(flushes).then(() => {});
    },

    async flushHistory(docId) {
      const path = canvasLogPath(docId);
      const owner = histories.get(path);
      try { await owner?.flush(); } catch (error) {
        logger.error('op log could not be flushed', { doc_id: docId, error });
      } finally {
        if (histories.get(path) === owner) histories.delete(path);
      }
    },

    async appendHistory(docId, entries) {
      try {
        await history(docId).append(entries);
      } catch (error) {
        logger.error('op log could not be appended', { doc_id: docId, error });
      }
    },

    async readHistory(docId) {
      try {
        if (!await writable(docId)) return [];
        return await history(docId).read();
      } catch {
        return [];
      }
    },

    subscribe() {
      // A single writer on a local disk; nothing foreign arrives.
      return () => {};
    },
  };
}
