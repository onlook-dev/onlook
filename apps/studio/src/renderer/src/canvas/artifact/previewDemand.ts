import type { ArtifactId, ArtifactPreviewRequest, ArtifactPreviewResult, ArtifactSummary } from '@studio/events';
import { studio } from '../../bridge.js';
import { previewImages, type PreviewImage, type PreviewImages } from './previewImages.js';
import { createPreviewWriter, previewSchedule, previewStorage, type PreviewSchedule, type PreviewStorage, type SavedPreview } from './previewPersistence.js';

export type PreviewState = (ArtifactPreviewResult | { outcome: 'reading' }) & { image?: string };

export const previewRequestFor = (
  artifactId: ArtifactId,
  nodePagePath: string | undefined,
  artifact: ArtifactSummary,
): ArtifactPreviewRequest => ({
  artifactId,
  pagePath: nodePagePath ?? artifact.pagePath,
  updatedAt: artifact.updatedAt,
});
const READING: PreviewState = { outcome: 'reading' };
const LIMIT = 96;
const BYTE_LIMIT = 32 * 1024 * 1024;
const SAVED_BYTE_LIMIT = 4 * 1024 * 1024;
const keyOf = (request: ArtifactPreviewRequest): string => JSON.stringify([request.artifactId, request.pagePath, request.updatedAt]);
const pageKeyOf = (request: ArtifactPreviewRequest): string => JSON.stringify([request.artifactId, request.pagePath]);

export function createPreviewDemand(
  read: (request: ArtifactPreviewRequest) => Promise<ArtifactPreviewResult>,
  storage?: PreviewStorage,
  readHeld?: (request: ArtifactPreviewRequest) => Promise<ArtifactPreviewResult>,
  images: PreviewImages = previewImages,
  schedule: PreviewSchedule = previewSchedule,
) {
  type Phase = 'queued' | 'reading' | 'decoding' | 'settled' | 'cancelled';
  type Operation = { phase: Phase; picture?: Picture };
  type Picture = PreviewImage & { owners: number };
  type Entry = {
    request: ArtifactPreviewRequest; state: PreviewState; order: number; operation: Operation;
    picture?: Picture; listeners: Set<(state: PreviewState) => void>;
  };
  type RestoreOwner = { retired: Set<string>; retained?: Set<string> };
  type Restoring = { request: ArtifactPreviewRequest; operation: Operation };
  type Catalog = { phase: 'ready'; saved: Map<string, SavedPreview>; bytes: number; pending: Map<string, Restoring> };
  type Lifecycle = { phase: 'cold' | 'loading'; owner: RestoreOwner } | Catalog;
  const entries = new Map<string, Entry>();
  const pictures = new Map<string, { request: ArtifactPreviewRequest; picture: Picture; order: number }>();
  const queue = new Set<Entry>();
  const covers = new Set<{ request: ArtifactPreviewRequest; listener: () => void }>();
  const askingHeld = new Map<string, { request: ArtifactPreviewRequest; operation: Operation }>();
  let lifecycle: Lifecycle = storage === undefined
    ? { phase: 'ready', saved: new Map(), bytes: 0, pending: new Map() }
    : { phase: 'cold', owner: { retired: new Set() } };
  let running = 0;
  let order = 0;
  let pictureBytes = 0;
  let entryBytes = 0;
  const cancelled = (operation: Operation): boolean => operation.phase === 'cancelled';

  function release(picture: Picture | undefined): void {
    if (picture === undefined) return;
    picture.owners -= 1;
    if (picture.owners === 0) images.revoke(picture.image);
  }

  function clearEntryPicture(entry: Entry): void {
    entryBytes -= entry.picture?.blob.size ?? 0;
    release(entry.picture);
    entry.picture = undefined;
  }

  function cancel(operation: Operation): void {
    operation.phase = 'cancelled';
    release(operation.picture);
    operation.picture = undefined;
  }

  async function prepare(source: string | Blob, operation: Operation): Promise<Picture | undefined> {
    if (cancelled(operation)) return undefined;
    const picture = { ...images.create(source), owners: 1 };
    operation.picture = picture;
    operation.phase = 'decoding';
    try {
      await images.decode(picture.image);
      if (cancelled(operation)) return undefined;
      operation.picture = undefined;
      return picture;
    } catch (error) {
      if (operation.picture === picture) { release(picture); operation.picture = undefined; }
      throw error;
    }
  }

  function retireHeld(artifactId: string, deleting = false): void {
    if (deleting && (lifecycle.phase === 'cold' || lifecycle.phase === 'loading')) lifecycle.owner.retired.add(artifactId);
    if (lifecycle.phase === 'ready') {
      for (const [key, pending] of lifecycle.pending) {
        if (pending.request.artifactId !== artifactId) continue;
        cancel(pending.operation);
        lifecycle.pending.delete(key);
      }
    }
    for (const [key, asking] of askingHeld) {
      if (asking.request.artifactId !== artifactId) continue;
      cancel(asking.operation);
      askingHeld.delete(key);
    }
  }

  function resetEntries(artifactId: string): void {
    for (const [key, entry] of entries) {
      if (entry.request.artifactId !== artifactId) continue;
      cancel(entry.operation);
      queue.delete(entry);
      entries.delete(key);
      const dropped = entry.picture;
      entryBytes -= dropped?.blob.size ?? 0;
      entry.picture = undefined;
      // Told, then released: an object URL revoked before its listener repaints dies under an <img> still loading it.
      try {
        for (const listener of entry.listeners) listener(shown(entry.request, READING));
      } finally {
        release(dropped);
      }
    }
  }

  function announce(key: string): void {
    for (const cover of covers) if (pageKeyOf(cover.request) === key) cover.listener();
    for (const entry of entries.values()) {
      if (pageKeyOf(entry.request) === key && entry.state.outcome !== 'ready') send(entry);
    }
  }

  function send(entry: Entry, added?: (state: PreviewState) => void): void {
    let dropped: Picture | undefined;
    if (entry.state.outcome !== 'ready') {
      const fallback = pictures.get(pageKeyOf(entry.request))?.picture;
      if (entry.picture !== fallback) {
        entryBytes -= entry.picture?.blob.size ?? 0;
        dropped = entry.picture;
        entry.picture = fallback;
        if (fallback !== undefined) { fallback.owners += 1; entryBytes += fallback.blob.size; }
      }
    }
    try {
      for (const listener of added === undefined ? entry.listeners : [added]) listener(shown(entry.request, entry.state));
    } finally {
      release(dropped);
    }
  }

  function changed(): void {
    writer?.changed();
  }

  function keepSaved(request: ArtifactPreviewRequest, blob: Blob): void {
    if (storage === undefined || lifecycle.phase !== 'ready') return;
    const key = pageKeyOf(request);
    lifecycle.bytes -= lifecycle.saved.get(key)?.blob.size ?? 0;
    lifecycle.saved.delete(key);
    if (blob.size > SAVED_BYTE_LIMIT) return;
    lifecycle.saved.set(key, { request, blob });
    lifecycle.bytes += blob.size;
    for (const [oldest, held] of lifecycle.saved) {
      if (lifecycle.saved.size <= LIMIT && lifecycle.bytes <= SAVED_BYTE_LIMIT) break;
      lifecycle.saved.delete(oldest);
      lifecycle.bytes -= held.blob.size;
    }
  }

  function remember(request: ArtifactPreviewRequest, picture: Picture, requestedOrder: number, persist = true): void {
    const key = pageKeyOf(request);
    const previous = pictures.get(key);
    if ((previous?.order ?? 0) > requestedOrder) return;
    pictureBytes -= previous?.picture.blob.size ?? 0;
    pictures.delete(key);
    picture.owners += 1;
    pictures.set(key, { request, picture, order: requestedOrder });
    pictureBytes += picture.blob.size;
    if (persist) {
      keepSaved(request, picture.blob);
      if (lifecycle.phase === 'ready') {
        const pending = lifecycle.pending.get(key);
        if (pending !== undefined) { cancel(pending.operation); lifecycle.pending.delete(key); }
      }
    }
    const shownPages = new Set([...covers].map((cover) => pageKeyOf(cover.request)));
    for (const entry of entries.values()) if (entry.listeners.size > 0) shownPages.add(pageKeyOf(entry.request));
    for (const [oldest, dropped] of pictures) {
      if (pictures.size <= LIMIT && pictureBytes <= BYTE_LIMIT) break;
      if (oldest === key || shownPages.has(oldest)) continue;
      pictures.delete(oldest);
      pictureBytes -= dropped.picture.blob.size;
      release(dropped.picture);
    }
    announce(key);
    release(previous?.picture);
    if (persist) changed();
  }

  function snapshot(): SavedPreview[] {
    if (lifecycle.phase === 'cold') startRestore();
    if (lifecycle.phase === 'cold' || lifecycle.phase === 'loading') throw new Error('Preview restore pending');
    const candidates = new Map<string, SavedPreview>();
    if (lifecycle.phase === 'ready') for (const [key, held] of lifecycle.saved) candidates.set(key, held);
    for (const [key, held] of pictures) {
      candidates.delete(key);
      candidates.set(key, { request: held.request, blob: held.picture.blob });
    }
    const saved: SavedPreview[] = [];
    let bytes = 0;
    for (const held of [...candidates.values()].reverse()) {
      if (saved.length >= LIMIT || bytes + held.blob.size > SAVED_BYTE_LIMIT) continue;
      bytes += held.blob.size;
      saved.push(held);
    }
    return saved.reverse();
  }

  const writer = storage === undefined ? undefined : createPreviewWriter(storage, snapshot, schedule);
  function startRestore(): void {
    if (storage === undefined || lifecycle.phase !== 'cold') return;
    const owner = lifecycle.owner;
    lifecycle = { phase: 'loading', owner };
    void Promise.resolve().then(() => storage.load()).then((saved) => {
      const catalog: Catalog = { phase: 'ready', saved: new Map(), bytes: 0, pending: new Map() };
      for (const held of saved.slice(-LIMIT).reverse()) {
        if (!(held?.blob instanceof Blob) || held.blob.type !== 'image/png' ||
          typeof held.request?.artifactId !== 'string' || typeof held.request.pagePath !== 'string' || typeof held.request.updatedAt !== 'string' ||
          owner.retired.has(held.request.artifactId) || (owner.retained !== undefined && !owner.retained.has(held.request.artifactId)) ||
          catalog.bytes + held.blob.size > SAVED_BYTE_LIMIT) continue;
        const key = pageKeyOf(held.request);
        if (!catalog.saved.has(key)) {
          catalog.saved.set(key, held);
          catalog.bytes += held.blob.size;
        }
      }
      catalog.saved = new Map([...catalog.saved].reverse());
      lifecycle = catalog;
      for (const held of pictures.values()) keepSaved(held.request, held.picture.blob);
    }).catch(() => {}).finally(() => {
      if (lifecycle.phase === 'loading') lifecycle = { phase: 'ready', saved: new Map(), bytes: 0, pending: new Map() };
      for (const entry of entries.values()) if (entry.listeners.size > 0) hydrate(entry.request);
      for (const cover of covers) hydrate(cover.request);
      writer?.resume();
    });
  }

  function hydrate(request: ArtifactPreviewRequest): void {
    startRestore();
    if (lifecycle.phase !== 'ready') return;
    const catalog = lifecycle;
    const key = pageKeyOf(request);
    const held = catalog.saved.get(key);
    if (held === undefined || pictures.has(key) || catalog.pending.has(key)) return;
    const operation: Operation = { phase: 'queued' };
    const pending = { request: held.request, operation };
    catalog.pending.set(key, pending);
    void prepare(held.blob, operation).then((picture) => {
      if (picture === undefined) return;
      if (!cancelled(operation) && lifecycle === catalog && catalog.pending.get(key) === pending && !pictures.has(key)) {
        remember(held.request, picture, 0, false);
      }
      release(picture);
    }).catch(() => {}).finally(() => {
      if (!cancelled(operation)) operation.phase = 'settled';
      if (catalog.pending.get(key) === pending) catalog.pending.delete(key);
    });
  }

  function releaseRestore(request: ArtifactPreviewRequest): void {
    if (lifecycle.phase !== 'ready') return;
    const key = pageKeyOf(request);
    if ([...covers].some((cover) => pageKeyOf(cover.request) === key) ||
      [...entries.values()].some((entry) => entry.listeners.size > 0 && pageKeyOf(entry.request) === key)) return;
    const pending = lifecycle.pending.get(key);
    if (pending === undefined) return;
    cancel(pending.operation);
    lifecycle.pending.delete(key);
  }

  function shown(request: ArtifactPreviewRequest, state: PreviewState): PreviewState {
    const picture = pictures.get(pageKeyOf(request));
    return state.outcome === 'ready' || picture === undefined ? state : { ...state, image: picture.picture.image };
  }

  function trim(): void {
    for (const [key, entry] of entries) {
      if (entries.size <= LIMIT && entryBytes <= BYTE_LIMIT) break;
      if (entry.listeners.size > 0) continue;
      entries.delete(key);
      queue.delete(entry);
      cancel(entry.operation);
      clearEntryPicture(entry);
    }
  }

  function drain(): void {
    while (running < 2 && queue.size > 0) {
      const entry = queue.values().next().value!;
      queue.delete(entry);
      if (entry.listeners.size === 0) continue;
      const operation = entry.operation;
      operation.phase = 'reading';
      running += 1;
      void Promise.resolve().then(async (): Promise<PreviewState> => {
        if (cancelled(operation)) return READING;
        const result = await read(entry.request);
        if (cancelled(operation)) return READING;
        if (result.outcome !== 'ready') return result;
        const picture = await prepare(result.image, operation);
        if (picture === undefined) return READING;
        if (cancelled(operation)) { release(picture); return READING; }
        entryBytes -= entry.picture?.blob.size ?? 0;
        release(entry.picture);
        entry.picture = picture;
        entryBytes += picture.blob.size;
        return { outcome: 'ready', image: picture.image };
      }).catch((): ArtifactPreviewResult => ({ outcome: 'unavailable' })).then((state) => {
        if (operation.phase === 'cancelled') return;
        operation.phase = 'settled';
        entry.state = state;
        if (state.outcome === 'ready' && entry.picture !== undefined) remember(entry.request, entry.picture, entry.order);
        send(entry);
      }).finally(() => { running -= 1; trim(); drain(); });
    }
  }

  function posterOf(request: ArtifactPreviewRequest): string | undefined {
    const picture = pictures.get(pageKeyOf(request));
    return picture !== undefined && keyOf(picture.request) === keyOf(request) ? picture.picture.image : undefined;
  }

  return {
    peek(request: ArtifactPreviewRequest): PreviewState { return shown(request, entries.get(keyOf(request))?.state ?? READING); },
    poster: posterOf,
    cover(request: ArtifactPreviewRequest, listener: () => void): () => void {
      const cover = { request, listener };
      covers.add(cover);
      hydrate(request);
      const key = keyOf(request);
      if (readHeld !== undefined && posterOf(request) === undefined && !askingHeld.has(key)) {
        const operation: Operation = { phase: 'reading' };
        const asking = { request, operation };
        askingHeld.set(key, asking);
        const requestedOrder = ++order;
        const settle = async (state: ArtifactPreviewResult): Promise<void> => {
          if (operation.phase === 'cancelled' || state.outcome !== 'ready') return;
          const picture = await prepare(state.image, operation);
          if (picture === undefined) return;
          if (cancelled(operation)) { release(picture); return; }
          remember(request, picture, requestedOrder);
          release(picture);
        };
        try {
          void readHeld(request).then(settle).catch(() => {}).finally(() => {
            if (askingHeld.get(key) === asking) askingHeld.delete(key);
            if (operation.phase !== 'cancelled') operation.phase = 'settled';
          });
        } catch {
          askingHeld.delete(key);
          operation.phase = 'settled';
        }
      }
      return () => {
        covers.delete(cover);
        releaseRestore(request);
        if ([...covers].some((other) => keyOf(other.request) === key)) return;
        const asking = askingHeld.get(key);
        if (asking !== undefined) {
          cancel(asking.operation);
          askingHeld.delete(key);
        }
      };
    },
    watch(request: ArtifactPreviewRequest, listener: (state: PreviewState) => void): () => void {
      const key = keyOf(request);
      let entry = entries.get(key);
      if (entry === undefined) {
        entry = { request, state: READING, order: ++order, operation: { phase: 'queued' }, listeners: new Set() };
        entries.set(key, entry);
      } else {
        entries.delete(key);
        entries.set(key, entry);
      }
      entry.listeners.add(listener);
      send(entry, listener);
      hydrate(request);
      if (entry.operation.phase === 'queued') queue.add(entry);
      drain();
      const held = entry;
      return () => {
        held.listeners.delete(listener);
        if (held.listeners.size === 0 && held.operation.phase !== 'settled') {
          cancel(held.operation);
          queue.delete(held);
          if (entries.get(key) === held) entries.delete(key);
          clearEntryPicture(held);
        }
        releaseRestore(request);
        trim();
      };
    },
    invalidate(artifactId: string): void {
      retireHeld(artifactId);
      resetEntries(artifactId);
    },
    forget(artifactId: string): void {
      retireHeld(artifactId, true);
      if (lifecycle.phase === 'ready') {
        for (const [key, held] of lifecycle.saved) {
          if (held.request.artifactId !== artifactId) continue;
          lifecycle.saved.delete(key);
          lifecycle.bytes -= held.blob.size;
        }
      }
      const dropped = new Map<string, Picture>();
      for (const [key, held] of pictures) {
        if (held.request.artifactId !== artifactId) continue;
        pictures.delete(key);
        pictureBytes -= held.picture.blob.size;
        dropped.set(key, held.picture);
      }
      // Always, even with nothing held here: a deleted artifact's own picture may still be on disk from an earlier launch.
      changed();
      // Told, then released: an object URL revoked before its listener repaints dies under an <img> still loading it.
      try {
        for (const key of dropped.keys()) announce(key);
      } finally {
        for (const picture of dropped.values()) release(picture);
      }
      resetEntries(artifactId);
    },
    retain(artifactIds: readonly string[]): void {
      const present = new Set(artifactIds);
      if (lifecycle.phase === 'cold' || lifecycle.phase === 'loading') lifecycle.owner.retained = present;
      const absent = new Set<string>();
      const drop = (artifactId: string): void => { if (!present.has(artifactId)) absent.add(artifactId); };
      for (const held of pictures.values()) drop(held.request.artifactId);
      for (const asking of askingHeld.values()) drop(asking.request.artifactId);
      for (const entry of entries.values()) drop(entry.request.artifactId);
      if (lifecycle.phase === 'ready') {
        for (const held of lifecycle.saved.values()) drop(held.request.artifactId);
        for (const pending of lifecycle.pending.values()) drop(pending.request.artifactId);
      }
      // Nothing new to save once the catalog is ready and the listing took nothing away; a listing is still
      // when a write that failed gets another go.
      if (absent.size === 0 && lifecycle.phase !== 'ready') changed();
      writer?.resume();
      for (const artifactId of absent) this.forget(artifactId);
    },
    retry(request: ArtifactPreviewRequest): void {
      const entry = entries.get(keyOf(request));
      if (entry === undefined || entry.operation.phase !== 'settled') return;
      const dropped = entry.picture;
      entryBytes -= dropped?.blob.size ?? 0;
      entry.picture = undefined;
      entry.state = READING;
      entry.operation = { phase: 'queued' };
      try {
        send(entry);
      } finally {
        release(dropped);
      }
      if (entry.listeners.size > 0) queue.add(entry);
      drain();
    },
  };
}

export const artifactPreviewDemand = createPreviewDemand(
  (request) => studio().artifactPreview(request),
  previewStorage(),
  (request) => studio().artifactPreviewHeld(request),
);
