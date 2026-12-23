import { useSyncExternalStore } from 'react';

const watchers = new Set<() => void>();
let unlisten: (() => void) | undefined;

export function documentHidden(): boolean {
  return document.visibilityState === 'hidden';
}

/** One listener for the page, however many watchers it has (ONL-3788). */
export function observeDocumentHidden(onChange: () => void): () => void {
  watchers.add(onChange);
  if (unlisten === undefined) {
    const announce = (): void => { for (const watcher of [...watchers]) watcher(); };
    document.addEventListener('visibilitychange', announce);
    unlisten = () => { document.removeEventListener('visibilitychange', announce); };
  }
  return () => {
    watchers.delete(onChange);
    if (watchers.size > 0 || unlisten === undefined) return;
    unlisten();
    unlisten = undefined;
  };
}

export function useDocumentHidden(): boolean {
  return useSyncExternalStore(observeDocumentHidden, documentHidden);
}
