import type { ImageBytes } from '@studio/events';
import { studio } from '../bridge.js';
import { useWorkspaceStore } from '../workspace/store.js';

export function imageBytesToObjectUrl(stored: ImageBytes): string {
  return URL.createObjectURL(
    new Blob([new Uint8Array(stored.bytes)], { type: stored.mediaType }),
  );
}

/** The stored bytes' own pixels: a thumbnail or a node sized without them reflows as the picture loads. */
export function decodeImageSize(url: string): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    const probe = new Image();
    probe.onload = () => resolve({ width: probe.naturalWidth, height: probe.naturalHeight });
    probe.onerror = () => resolve(null);
    probe.src = url;
  });
}

export interface ImageCache {
  clear(): void;
  retain: (ref: { id: string }) => () => void;
  subscribeClear: (listener: () => void) => () => void;
  version: () => number;
  /** The id is all that is read: a canvas image node carries no media type (ONL-2486). */
  resolve: (ref: { id: string }) => Promise<string | null>;
  /** The settled answer, or `undefined` while there is none. A remount that must not flash its empty state reads this first (ONL-2488). */
  peek: (ref: { id: string }) => string | null | undefined;
}

export function createImageCache(
  fetchBytes: (req: { id: string }) => Promise<ImageBytes | null>,
  capacity = 128,
): ImageCache {
  type Entry =
    | { phase: 'loading'; promise: Promise<string | null> }
    | { phase: 'ready'; url: string | null; bytes: number }
    | { phase: 'cleared' };
  type Slot = { entry: Entry; owners: number };
  const entries = new Map<string, Slot>();
  const idle = new Map<string, number>();
  const listeners = new Set<() => void>();
  let bytes = 0;
  let version = 0;
  const take = (id: string): void => {
    const size = idle.get(id);
    if (size === undefined) return;
    idle.delete(id);
    bytes -= size;
  };
  const remove = (id: string): void => {
    const slot = entries.get(id);
    take(id);
    entries.delete(id);
    if (slot === undefined) return;
    if (slot.entry.phase === 'ready' && slot.entry.url !== null) URL.revokeObjectURL(slot.entry.url);
    slot.entry = { phase: 'cleared' };
  };
  const trim = (): void => {
    while (idle.size > Math.max(1, capacity) || (bytes > 64 * 1024 * 1024 && idle.size > 1)) remove(idle.keys().next().value!);
  };
  const rest = (id: string, slot: Slot): void => {
    if (slot.owners !== 0 || slot.entry.phase !== 'ready' || entries.get(id) !== slot) return;
    take(id);
    idle.set(id, slot.entry.bytes);
    bytes += slot.entry.bytes;
    trim();
  };
  const load = (ref: { id: string }): Slot => {
    const held = entries.get(ref.id);
    if (held !== undefined) {
      rest(ref.id, held);
      return held;
    }
    const slot: Slot = {
      owners: 0,
      entry: {
        phase: 'loading',
        promise: fetchBytes({ id: ref.id }).catch(() => null).then((stored) => {
          if (slot.entry.phase === 'cleared' || entries.get(ref.id) !== slot) return null;
          const url = stored ? imageBytesToObjectUrl(stored) : null;
          slot.entry = { phase: 'ready', url, bytes: stored?.bytes.byteLength ?? 0 };
          rest(ref.id, slot);
          return url;
        }),
      },
    };
    entries.set(ref.id, slot);
    return slot;
  };

  return {
    retain(ref) {
      const slot = load(ref);
      take(ref.id);
      slot.owners += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        slot.owners -= 1;
        rest(ref.id, slot);
      };
    },
    subscribeClear(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    version: () => version,
    resolve(ref: { id: string }): Promise<string | null> {
      const { entry } = load(ref);
      switch (entry.phase) {
        case 'loading': return entry.promise;
        case 'ready': return Promise.resolve(entry.url);
        case 'cleared': return Promise.resolve(null);
      }
    },
    peek(ref: { id: string }): string | null | undefined {
      const slot = entries.get(ref.id);
      if (slot === undefined) return undefined;
      rest(ref.id, slot);
      return slot.entry.phase === 'ready' ? slot.entry.url : undefined;
    },
    clear() {
      for (const id of entries.keys()) remove(id);
      version += 1;
      for (const listener of listeners) listener();
    },
  };
}

let appCache: ImageCache | undefined;

function cache(): ImageCache {
  if (appCache === undefined) {
    appCache = createImageCache((req) => studio().imageBytes(req));
    useWorkspaceStore.subscribe((state, previous) => {
      if (state.run !== previous.run || state.workspace?.workspacePath !== previous.workspace?.workspacePath) appCache?.clear();
    });
  }
  return appCache;
}

export const resolveImage = Object.assign(
  (ref: { id: string }): Promise<string | null> => cache().resolve(ref),
  {
    retain: (ref: { id: string }): (() => void) => cache().retain(ref),
    subscribe: (listener: () => void): (() => void) => cache().subscribeClear(listener),
    version: (): number => cache().version(),
    peek: (ref: { id: string }): string | null | undefined => cache().peek(ref),
  },
);

export function peekImage(ref: { id: string }): string | null | undefined {
  return cache().peek(ref);
}
