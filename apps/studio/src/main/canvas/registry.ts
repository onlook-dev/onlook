import { randomUUID } from 'node:crypto';
import type { CanvasDocId } from '@studio/events';
import { defineDomain } from '../state/store.js';
import { normalizePath, workspaceRoot } from '../workspace/store.js';
import type { CanvasDocLoad, CanvasDocumentStore } from './adapter.js';

const missingDocuments = Symbol('missingDocuments');

interface CanvasRegistryState {
  documents: Record<string, CanvasDocId>;
  [missingDocuments]?: boolean;
}

const domain = defineDomain<CanvasRegistryState>({
  name: 'canvas-registry',
  version: 1,
  fallback: () => ({ documents: {} }),
  readCurrent: (data) => {
    const saved = data as Partial<CanvasRegistryState> | null | undefined;
    return { ...saved, documents: saved?.documents ?? {}, [missingDocuments]: saved?.documents == null };
  },
  root: workspaceRoot,
});

function bindCanvasDoc(key: string, docId: CanvasDocId, replace: boolean): CanvasDocId {
  let repairing = false;
  try {
    domain.update((state) => {
      repairing = state[missingDocuments] === true;
      if (!replace) docId = state.documents[key] ?? docId;
      return { documents: { ...state.documents, [key]: docId } };
    });
  } catch (error) {
    if (repairing) resetCanvasRegistryCache();
    throw error;
  }
  return docId;
}

export function canvasDocIdFor(worktreePath: string): CanvasDocId {
  const key = normalizePath(worktreePath);
  const existing = domain.read().documents[key];
  if (existing !== undefined) return existing;
  return bindCanvasDoc(key, randomUUID(), false);
}

/** Never mints: asking about a project is not opening it. */
export function knownCanvasDocId(worktreePath: string): CanvasDocId | undefined {
  return domain.read().documents[normalizePath(worktreePath)];
}

export function hasMissingCanvasDocuments(): boolean {
  return domain.read()[missingDocuments] === true;
}

export function worktreeForCanvasDoc(docId: CanvasDocId): string | undefined {
  const documents = domain.read().documents;
  for (const [worktree, held] of Object.entries(documents)) {
    if (held === docId) return worktree;
  }
  return undefined;
}

export function rebindCanvasDoc(worktreePath: string, docId: CanvasDocId): void {
  bindCanvasDoc(normalizePath(worktreePath), docId, true);
}

/** The association only; the file is `deleteCanvasDocFiles`' (ONL-2152). */
export function forgetCanvasDoc(worktreePath: string): void {
  const key = normalizePath(worktreePath);
  domain.update((state) => {
    if (state.documents[key] === undefined) return state;
    const documents = { ...state.documents };
    delete documents[key];
    return { documents };
  });
}

export async function openCanvasDoc(
  worktreePath: string,
  store: CanvasDocumentStore,
): Promise<CanvasDocLoad> {
  const loaded = await store.load(canvasDocIdFor(worktreePath));
  if (loaded.outcome === 'recovered') rebindCanvasDoc(worktreePath, loaded.doc.docId);
  return loaded;
}

export function resetCanvasRegistryCache(): void {
  domain.reset();
}
