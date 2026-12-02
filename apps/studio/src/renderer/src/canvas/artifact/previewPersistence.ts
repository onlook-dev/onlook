import type { ArtifactPreviewRequest } from '@studio/events';

export type SavedPreview = { request: ArtifactPreviewRequest; blob: Blob };
export type PreviewStorage = {
  load(): Promise<readonly SavedPreview[]>;
  save(pictures: readonly SavedPreview[]): Promise<void>;
};
export type PreviewSchedule = {
  idle(callback: () => void): () => void;
  pagehide(callback: () => void): () => void;
};

export const previewSchedule: PreviewSchedule = {
  idle(callback) {
    const handle = window.requestIdleCallback(callback, { timeout: 1000 });
    return () => window.cancelIdleCallback(handle);
  },
  pagehide(callback) {
    window.addEventListener('pagehide', callback);
    return () => window.removeEventListener('pagehide', callback);
  },
};

export function createPreviewWriter(storage: PreviewStorage, snapshot: () => SavedPreview[], schedule: PreviewSchedule) {
  type State = { phase: 'clean' | 'retry' | 'disposed' } |
    { phase: 'scheduled'; cancel: () => void } | { phase: 'writing'; version: number };
  let state: State = { phase: 'clean' };
  let version = 0;

  function flush(): void {
    if (state.phase !== 'scheduled' && state.phase !== 'retry') return;
    if (state.phase === 'scheduled') state.cancel();
    const writing = ++version;
    state = { phase: 'writing', version: writing };
    const owns = (): boolean => state.phase === 'writing' && state.version === writing;
    try {
      void storage.save(snapshot()).then(() => {
        if (owns()) state = { phase: 'clean' };
      }, () => {
        if (owns()) state = { phase: 'retry' };
      });
    } catch {
      if (owns()) state = { phase: 'retry' };
    }
  }

  const stopPagehide = schedule.pagehide(flush);
  function changed(): void {
    if (state.phase === 'disposed' || state.phase === 'scheduled') return;
    state = { phase: 'scheduled', cancel: schedule.idle(flush) };
  }

  return {
    changed,
    resume(): void { if (state.phase === 'retry') changed(); },
    dispose(): void {
      flush();
      state = { phase: 'disposed' };
      stopPagehide();
    },
  };
}

export function previewStorage(): PreviewStorage | undefined {
  if (typeof indexedDB === 'undefined') return undefined;
  type Connection = { phase: 'cold' } | { phase: 'opening'; ready: Promise<IDBDatabase> } |
    { phase: 'open'; database: IDBDatabase } | { phase: 'closed'; error: Error | DOMException };
  let connection: Connection = { phase: 'cold' };

  function open(): void {
    let request: IDBOpenDBRequest;
    try { request = indexedDB.open('studio.artifact-previews', 1); } catch (error) {
      connection = { phase: 'closed', error: error instanceof Error ? error : new Error('Preview storage unavailable') };
      return;
    }
    const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
    const opening = { phase: 'opening' as const, ready: promise };
    connection = opening;
    const fail = (error: Error | DOMException): void => {
      if (connection !== opening) return;
      connection = { phase: 'closed', error };
      reject(error);
    };
    request.onupgradeneeded = () => request.result.createObjectStore('pictures');
    request.onsuccess = () => {
      const database = request.result;
      if (connection !== opening) { database.close(); return; }
      connection = { phase: 'open', database };
      const closed = (): void => {
        if (connection.phase === 'open' && connection.database === database) {
          connection = { phase: 'closed', error: new Error('Preview storage closed') };
        }
      };
      database.onversionchange = () => { database.close(); closed(); };
      database.onclose = closed;
      resolve(database);
    };
    request.onerror = () => fail(request.error ?? new Error('Preview storage unavailable'));
    request.onblocked = () => fail(new Error('Preview storage blocked'));
  }

  function connected(mode: IDBTransactionMode, pictures?: readonly SavedPreview[]): Promise<SavedPreview[]> {
    switch (connection.phase) {
      case 'cold': open(); return connected(mode, pictures);
      case 'open': return transaction(connection.database, mode, pictures);
      case 'closed': return Promise.reject(connection.error);
      case 'opening': return connection.ready.then((database) => {
        if (connection.phase !== 'open' || connection.database !== database) throw new Error('Preview storage closed');
        return transaction(database, mode, pictures);
      });
    }
  }

  function transaction(database: IDBDatabase, mode: IDBTransactionMode, pictures?: readonly SavedPreview[]): Promise<SavedPreview[]> {
    return new Promise((resolve, reject) => {
      const transaction = database.transaction('pictures', mode);
      const store = transaction.objectStore('pictures');
      const request = mode === 'readonly' ? store.get('held') : store.put(pictures, 'held');
      transaction.oncomplete = () => resolve(mode === 'readonly' && Array.isArray(request.result) ? request.result : []);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  return {
    load: () => connected('readonly'),
    save: (pictures) => connected('readwrite', pictures).then(() => {}),
  };
}
