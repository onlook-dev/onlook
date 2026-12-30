import { parentPort, workerData } from 'node:worker_threads';
import type { TranscriptReply, TranscriptRequest, TranscriptRoots } from './transcript-protocol.js';
import { canLoadBeforeMove, TranscriptStorage, TRANSCRIPT_SAVE_DELAY_MS } from './transcript-storage.js';
import { sweepStoredImages } from '../images/gc-worker.js';

const parent = parentPort;
if (parent === null) throw new Error('transcript worker requires a parent');
const { root, opened, first, isRetry } = workerData as { root: string; opened: string[]; first?: TranscriptRequest; isRetry: boolean };
const storage = new TranscriptStorage(root);
for (const cwd of opened) storage.open(cwd);
let publication: { phase: 'idle' } | { phase: 'scheduled'; timer: ReturnType<typeof setTimeout> } = { phase: 'idle' };
let rootVersion = 0;

function roots(): TranscriptRoots {
  return { version: rootVersion, rootsComplete: storage.rootsComplete(), imageRoots: storage.roots() };
}

function inventory(): void {
  parent?.postMessage({ kind: 'inventory', ...roots() } satisfies TranscriptReply);
}

function failure(error: unknown): string {
  return error instanceof Error ? error.message : 'transcript persistence failed';
}

function flush(settle = false): Record<string, number> {
  if (publication.phase === 'scheduled') clearTimeout(publication.timer);
  publication = { phase: 'idle' };
  const revisions = settle ? storage.settle() : storage.flush();
  parent?.postMessage({ kind: 'persisted', revisions, imageRoots: storage.roots(), version: rootVersion } satisfies TranscriptReply);
  return revisions;
}

// Startup reads every chat and any could kill it, so this goes first, unless its rows may still be in the old shared file (ONL-3812).
const isAnsweredFirst = first !== undefined && 'cwd' in first.operation && canLoadBeforeMove(root, first.operation.cwd, isRetry);
if (first !== undefined && isAnsweredFirst) answer(first);

try {
  storage.migrate();
  inventory();
} catch (error) {
  parent.postMessage({ kind: 'failure', error: failure(error) } satisfies TranscriptReply);
}

if (first !== undefined && !isAnsweredFirst) answer(first);
parent.on('message', answer);

function answer(request: TranscriptRequest): void {
  let reply: TranscriptReply;
  try {
    const operation = request.operation;
    let value: unknown;
    switch (operation.kind) {
      case 'collect-images': value = sweepStoredImages(operation.request, () => ({ roots: storage.roots(), complete: storage.rootsComplete() })); break;
      case 'read': value = storage.read(operation.cwd, operation.harness, 'refuse'); storage.open(operation.cwd); break;
      case 'answered': value = storage.answered(operation.cwd, 'refuse'); break;
      case 'all': value = { transcripts: storage.all(), ...roots() }; break;
      case 'roots': value = roots(); break;
      case 'patch':
        storage.patch(operation.cwd, operation.harness, operation.start, operation.events, operation.revision);
        rootVersion += 1;
        if (publication.phase === 'idle') {
          const scheduled = { phase: 'scheduled' as const, timer: setTimeout(() => {
            if (publication !== scheduled) return;
            try { flush(); } catch (error) {
              parent?.postMessage({ kind: 'failure', error: failure(error) } satisfies TranscriptReply);
            }
          }, TRANSCRIPT_SAVE_DELAY_MS) };
          publication = scheduled;
        }
        break;
      case 'clear': storage.clear(operation.cwd, operation.harness); rootVersion += 1; inventory(); break;
      case 'forget': storage.forget(operation.cwd); rootVersion += 1; inventory(); break;
      case 'set-aside': storage.setAside(operation.cwd); rootVersion += 1; inventory(); break;
      case 'reopen': storage.reopen(operation.cwd); inventory(); break;
      case 'flush': value = flush(operation.settle === true); break;
    }
    reply = { kind: 'reply', id: request.id, ok: true, value };
  } catch (error) {
    reply = { kind: 'reply', id: request.id, ok: false, error: failure(error) };
  }
  if (request.port !== undefined && request.signal !== undefined) {
    request.port.postMessage(reply);
    request.port.close();
    const signal = new Int32Array(request.signal);
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
  } else {
    parent?.postMessage(reply);
  }
}
