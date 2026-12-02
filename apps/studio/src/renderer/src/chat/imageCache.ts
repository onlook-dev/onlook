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
  /** The id is all that is read: a canvas image node carries no media type (ONL-2486). */
  resolve: (ref: { id: string }) => Promise<string | null>;
  /** The settled answer, or `undefined` while there is none. A remount that must not flash its empty state reads this first (ONL-2488). */
  peek: (ref: { id: string }) => string | null | undefined;
}

export function createImageCache(
  fetchBytes: (req: { id: string }) => Promise<ImageBytes | null>,
  capacity = 128,
): ImageCache {
  type Entry = { phase: 'loading'; promise: Promise<string | null> } | { phase: 'ready'; url: string | null; bytes: number };
  const entries = new Map<string, Entry>();
  let bytes = 0;
  const remove = (id: string): void => {
    const entry = entries.get(id);
    entries.delete(id);
    if (entry?.phase === 'ready') {
      bytes -= entry.bytes;
      if (entry.url !== null) URL.revokeObjectURL(entry.url);
    }
  };
  const trim = (): void => {
    while (entries.size > Math.max(1, capacity) || (bytes > 64 * 1024 * 1024 && entries.size > 1)) remove(entries.keys().next().value!);
  };
  const touch = (id: string): Entry | undefined => {
    const entry = entries.get(id);
    if (entry !== undefined) { entries.delete(id); entries.set(id, entry); }
    return entry;
  };

  return {
    resolve(ref: { id: string }): Promise<string | null> {
      const held = touch(ref.id);
      if (held !== undefined) return held.phase === 'loading' ? held.promise : Promise.resolve(held.url);
      const entry: Entry = { phase: 'loading', promise: fetchBytes({ id: ref.id }).catch(() => null).then((stored) => {
          if (entries.get(ref.id) !== entry) return null;
          const url = stored ? imageBytesToObjectUrl(stored) : null;
          const size = stored?.bytes.byteLength ?? 0;
          entries.set(ref.id, { phase: 'ready', url, bytes: size });
          bytes += size;
          trim();
          return url;
        }) };
      entries.set(ref.id, entry);
      trim();
      return entry.promise;
    },
    peek(ref: { id: string }): string | null | undefined {
      const entry = touch(ref.id);
      return entry?.phase === 'ready' ? entry.url : undefined;
    },
    clear() { for (const id of entries.keys()) remove(id); },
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

export function resolveImage(ref: { id: string }): Promise<string | null> {
  return cache().resolve(ref);
}

export function peekImage(ref: { id: string }): string | null | undefined {
  return cache().peek(ref);
}
