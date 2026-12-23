import { useSyncExternalStore } from 'react';

const watchers = new Set<() => void>();
let listening: (() => void) | undefined;

export function documentHidden(): boolean {
  return document.visibilityState === 'hidden';
}

/** One listener for the page, however many watchers it has: a Canvas asks this once per Frame (ONL-3788). */
export function observeDocumentHidden(onChange: () => void): () => void {
  watchers.add(onChange);
  if (listening === undefined) {
    const announce = (): void => { for (const watcher of [...watchers]) watcher(); };
    document.addEventListener('visibilitychange', announce);
    listening = () => { document.removeEventListener('visibilitychange', announce); };
  }
  return () => {
    watchers.delete(onChange);
    if (watchers.size > 0 || listening === undefined) return;
    listening();
    listening = undefined;
  };
}

export function useDocumentHidden(): boolean {
  return useSyncExternalStore(observeDocumentHidden, documentHidden);
}
