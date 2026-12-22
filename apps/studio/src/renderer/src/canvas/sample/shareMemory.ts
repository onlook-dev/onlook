import { shareLink, type OnlookState, type ShareSnapshot } from '@studio/events';
import { useWorkspaceStore } from '../../workspace/store.js';

export interface ShareMemoryKey {
  docId: string;
  nodeId: string;
  session: string | null;
}

export interface ShareMemory {
  peek(key: ShareMemoryKey): ShareSnapshot | undefined;
  confirm(key: ShareMemoryKey, snapshot: ShareSnapshot): void;
  forget(key: ShareMemoryKey): void;
  clear(): void;
}

/** The signed-in session and its epoch: `onlookState` resets its revision counter, so an entry carries the identity itself (ONL-3776). */
export function shareSessionIdentity(state: OnlookState | null): string | null {
  return state?.session === 'signed-in' ? `signed-in:${state.sessionEpoch ?? 0}` : null;
}

export function createShareMemory(): ShareMemory {
  const entries = new Map<string, { snapshot: ShareSnapshot; session: string | null }>();
  const keyOf = (key: ShareMemoryKey): string => JSON.stringify([key.docId, key.nodeId]);
  return {
    peek(key) {
      const entry = entries.get(keyOf(key));
      return entry !== undefined && entry.session === key.session ? entry.snapshot : undefined;
    },
    confirm(key, snapshot) {
      if (shareLink(snapshot) === undefined) entries.delete(keyOf(key));
      else entries.set(keyOf(key), { snapshot, session: key.session });
    },
    forget(key) {
      entries.delete(keyOf(key));
    },
    clear() {
      entries.clear();
    },
  };
}

export function followProjectChanges(memory: ShareMemory): () => void {
  return useWorkspaceStore.subscribe((state, previous) => {
    if (state.run !== previous.run || state.workspace?.workspacePath !== previous.workspace?.workspacePath) memory.clear();
  });
}

let held: ShareMemory | undefined;

export const shareMemory: ShareMemory = {
  peek: (key) => memory().peek(key),
  confirm: (key, snapshot) => memory().confirm(key, snapshot),
  forget: (key) => memory().forget(key),
  clear: () => memory().clear(),
};

function memory(): ShareMemory {
  if (held === undefined) {
    held = createShareMemory();
    /** One memory per renderer, so its subscription is dropped only when the Tab goes (ONL-3776). */
    followProjectChanges(held);
  }
  return held;
}
