import { describe, expect, it } from 'bun:test';
import type { ImageBytes, ImageRef } from '@studio/events';
import { createImageCache } from './imageCache.js';

const REF: ImageRef = { id: 'ws-1', mediaType: 'image/png' };
const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

function countingFetcher(answer: ImageBytes | null): {
  fetch: (req: { id: string }) => Promise<ImageBytes | null>;
  calls: () => number;
} {
  let n = 0;
  return {
    fetch: () => {
      n += 1;
      return Promise.resolve(answer);
    },
    calls: () => n,
  };
}

describe('createImageCache', () => {
  it('keeps 129 concurrent owned reads usable until their consumers release them', async () => {
    const pending: ((stored: ImageBytes) => void)[] = [];
    const cache = createImageCache(() => new Promise((resolve) => { pending.push(resolve); }));
    const refs = Array.from({ length: 129 }, (_, index) => ({ id: `image-${String(index)}` }));
    const releases = refs.map((ref) => cache.retain(ref));
    const reads = refs.map((ref) => cache.resolve(ref));
    for (const finish of pending) finish({ bytes: PNG_BYTES, mediaType: 'image/png' });
    const urls = await Promise.all(reads);
    for (const url of urls) {
      expect(url).toStartWith('blob:');
      expect((await fetch(url!)).ok).toBe(true);
    }
    releases.forEach((release) => release());
    expect(cache.peek(refs[0]!)).toBeUndefined();
    await expect(fetch(urls[0]!)).rejects.toThrow();
    cache.clear();
  });

  it('keeps an older active read usable when it finishes last across the byte budget', async () => {
    const pending: ((stored: ImageBytes) => void)[] = [];
    const cache = createImageCache(() => new Promise((resolve) => { pending.push(resolve); }));
    const refs = Array.from({ length: 7 }, (_, index) => ({ id: `large-${String(index)}` }));
    const releases = refs.map((ref) => cache.retain(ref));
    const reads = refs.map((ref) => cache.resolve(ref));
    const stored: ImageBytes = { bytes: new Uint8Array(10 * 1024 * 1024), mediaType: 'image/png' };
    for (const finish of pending.slice(1)) finish(stored);
    await Promise.all(reads.slice(1));
    pending[0]!(stored);
    const urls = await Promise.all(reads);
    for (const url of urls) expect((await fetch(url!)).ok).toBe(true);
    releases.forEach((release) => release());
    await expect(fetch(urls[0]!)).rejects.toThrow();
    cache.clear();
  });

  it('does not evict a shared ready URL until its last owner releases it', async () => {
    const cache = createImageCache(async () => ({ bytes: PNG_BYTES, mediaType: 'image/png' }), 1);
    const releaseFirst = cache.retain(REF);
    const releaseSecond = cache.retain(REF);
    const url = await cache.resolve(REF);
    await cache.resolve({ id: 'other' });
    releaseFirst();
    releaseFirst();
    expect((await fetch(url!)).ok).toBe(true);
    releaseSecond();
    await cache.resolve({ id: 'replacement' });
    await expect(fetch(url!)).rejects.toThrow();
    cache.clear();
  });

  it('invalidates listeners once and isolates old releases from replacement reads', async () => {
    const cache = createImageCache(async () => ({ bytes: PNG_BYTES, mediaType: 'image/png' }), 1);
    let heard = 0;
    const unsubscribe = cache.subscribeClear(() => { heard += 1; });
    const oldRelease = cache.retain(REF);
    const oldUrl = await cache.resolve(REF);
    cache.clear();
    expect(heard).toBe(1);
    const release = cache.retain(REF);
    const url = await cache.resolve(REF);
    oldRelease();
    await cache.resolve({ id: 'other' });
    expect((await fetch(url!)).ok).toBe(true);
    await expect(fetch(oldUrl!)).rejects.toThrow();
    release();
    unsubscribe();
    cache.clear();
    expect(heard).toBe(1);
  });

  it('releases image URLs across repeated project switches without retaining old entries', async () => {
    const { fetch: fetchBytes } = countingFetcher({ bytes: PNG_BYTES, mediaType: 'image/png' });
    const cache = createImageCache(fetchBytes);
    for (let project = 0; project < 40; project += 1) {
      const ref = { id: `project-${String(project)}` };
      const url = await cache.resolve(ref);
      expect(cache.peek(ref)).toBe(url);
      cache.clear();
      expect(cache.peek(ref)).toBeUndefined();
      await expect(fetch(url!)).rejects.toThrow();
    }
  });

  it('revokes the least recently used URL and clears in-flight reads on a project switch', async () => {
    const { fetch: fetchBytes } = countingFetcher({ bytes: PNG_BYTES, mediaType: 'image/png' });
    const cache = createImageCache(fetchBytes, 2);
    const first = await cache.resolve({ id: 'first' });
    await cache.resolve({ id: 'second' });
    await cache.resolve({ id: 'third' });
    expect(cache.peek({ id: 'first' })).toBeUndefined();
    await expect(fetch(first!)).rejects.toThrow();
    cache.clear();
    expect(cache.peek({ id: 'third' })).toBeUndefined();
  });

  it('does not publish a read that finishes after clear', async () => {
    let finish!: (bytes: ImageBytes) => void;
    const cache = createImageCache(() => new Promise((resolve) => { finish = resolve; }));
    const pending = cache.resolve(REF);
    cache.clear();
    finish({ bytes: PNG_BYTES, mediaType: 'image/png' });
    expect(await pending).toBeNull();
    expect(cache.peek(REF)).toBeUndefined();
  });

  it('keeps a saved image id readable through a fresh cache', async () => {
    const storedRef: ImageRef = {
      id: '86167e6864c9/0ae352d0-e43d-411e-a495-08504588094e',
      mediaType: 'image/png',
    };
    const requested: string[] = [];
    const readStored = async ({ id }: { id: string }): Promise<ImageBytes | null> => {
      requested.push(id);
      return id === storedRef.id ? { bytes: PNG_BYTES, mediaType: 'image/png' } : null;
    };
    const before = await createImageCache(readStored).resolve(storedRef);
    const after = await createImageCache(readStored).resolve(storedRef);
    if (!before || !after) throw new Error('saved image did not resolve');
    try {
      expect(requested).toEqual([storedRef.id, storedRef.id]);
      expect(new Uint8Array(await (await fetch(before)).arrayBuffer())).toEqual(PNG_BYTES);
      expect(new Uint8Array(await (await fetch(after)).arrayBuffer())).toEqual(PNG_BYTES);
    } finally {
      URL.revokeObjectURL(before);
      URL.revokeObjectURL(after);
    }
  });

  it('answers N concurrent resolves with one fetch', async () => {
    const { fetch, calls } = countingFetcher({ bytes: PNG_BYTES, mediaType: 'image/png' });
    const cache = createImageCache(fetch);
    const [a, b, c] = await Promise.all([
      cache.resolve(REF),
      cache.resolve(REF),
      cache.resolve(REF),
    ]);
    expect(calls()).toBe(1);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(a).toStartWith('blob:');
  });

  it('answers null for a missing blob and does not refetch it', async () => {
    const { fetch, calls } = countingFetcher(null);
    const cache = createImageCache(fetch);
    expect(await cache.resolve(REF)).toBeNull();
    expect(await cache.resolve(REF)).toBeNull();
    expect(calls()).toBe(1);
  });

  it('a rejecting fetcher degrades to the placeholder, never a throw', async () => {
    const cache = createImageCache(() => Promise.reject(new Error('ipc down')));
    expect(await cache.resolve(REF)).toBeNull();
  });

  it('hands a settled url back without waiting, so a remount draws it on its first render', async () => {
    const { fetch } = countingFetcher({ bytes: PNG_BYTES, mediaType: 'image/png' });
    const cache = createImageCache(fetch);
    // Nothing is known about an id nobody has asked for, and `undefined` is not `null`.
    expect(cache.peek(REF)).toBeUndefined();

    const url = await cache.resolve(REF);

    expect(cache.peek(REF)).toBe(url);
  });

  it('peeks nothing while the first read is still in flight', () => {
    const cache = createImageCache(() => new Promise<ImageBytes | null>(() => undefined));
    void cache.resolve(REF);
    expect(cache.peek(REF)).toBeUndefined();
  });

  it('peeks the missing answer too, so an absent blob does not re-flash the reading box', async () => {
    const cache = createImageCache(() => Promise.resolve(null));
    await cache.resolve(REF);
    expect(cache.peek(REF)).toBeNull();
  });
});
