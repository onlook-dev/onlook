import { expect, it } from 'bun:test';
import type { ArtifactPreviewRequest, ArtifactPreviewResult } from '@studio/events';
import { createPreviewDemand as createDemand } from './previewDemand.js';
import { previewBlob, previewImages, type PreviewImages } from './previewImages.js';
import type { PreviewSchedule, PreviewStorage, SavedPreview } from './previewPersistence.js';

const images: PreviewImages = {
  create: (source) => ({ blob: previewBlob(source), image: typeof source === 'string' ? `blob:fixture-${source.slice('data:image/png;base64,'.length)}` : 'blob:restored' }),
  decode: async () => {},
  revoke: () => {},
};

function persistence(saved: readonly SavedPreview[] = []) {
  let pictures = saved;
  const writes: (readonly SavedPreview[])[] = [];
  const idle = new Set<() => void>();
  const pagehide = new Set<() => void>();
  const schedule: PreviewSchedule = {
    idle: (callback) => { idle.add(callback); return () => { idle.delete(callback); }; },
    pagehide: (callback) => { pagehide.add(callback); },
  };
  const storage: PreviewStorage = {
    load: async () => pictures,
    save: async (next) => { pictures = structuredClone(next); writes.push(pictures); },
  };
  return { storage, schedule, writes, idle, hide: () => { for (const callback of pagehide) callback(); } };
}

const createPreviewDemand = (
  read: Parameters<typeof createDemand>[0],
  saved?: ReturnType<typeof persistence>,
  readHeld?: Parameters<typeof createDemand>[2],
) => createDemand(read, saved?.storage, readHeld, images, saved?.schedule);

const request: ArtifactPreviewRequest = { artifactId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', pagePath: 'pages/home.html', updatedAt: 'one' };
const ready: ArtifactPreviewResult = { outcome: 'ready', image: 'data:image/png;base64,Zm9v' };
const readyImage = 'blob:fixture-Zm9v';
const updatedImage = 'blob:fixture-dHdv';
const readyDisplay = { outcome: 'ready', image: readyImage } as const;
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function managedImages(decode: PreviewImages['decode'] = async () => {}) {
  const created: string[] = [];
  const revoked: string[] = [];
  const images: PreviewImages = {
    create(source) {
      const picture = previewImages.create(source);
      created.push(picture.image);
      return picture;
    },
    decode,
    revoke(image) { revoked.push(image); previewImages.revoke(image); },
  };
  return { images, created, revoked };
}

it('keeps the previous page image across invalidation, remount and a failed replacement', async () => {
  let replacement: (value: ArtifactPreviewResult) => void = () => {};
  let reads = 0;
  const demand = createPreviewDemand(async () => ++reads === 1 ? ready : new Promise((resolve) => { replacement = resolve; }));
  const stop = demand.watch(request, () => {});
  await tick();
  demand.invalidate(request.artifactId);
  stop();
  const next = { ...request, updatedAt: 'two' };
  expect(demand.peek(next)).toEqual({ outcome: 'reading', image: readyImage });
  const unwatch = demand.watch(next, () => {});
  await tick();
  expect(demand.peek(next)).toEqual({ outcome: 'reading', image: readyImage });
  replacement({ outcome: 'unavailable' });
  await tick();
  expect(demand.peek(next)).toEqual({ outcome: 'unavailable', image: readyImage });
  expect(demand.peek({ ...next, pagePath: 'other.html' }).outcome).toBe('reading');
  unwatch();
});

it('posters only the picture taken at the request it is asked about, while peek keeps serving the page', async () => {
  const updated: ArtifactPreviewResult = { outcome: 'ready', image: 'data:image/png;base64,dHdv' };
  let reads = 0;
  const demand = createPreviewDemand(async () => ++reads === 1 ? ready : updated);
  const stop = demand.watch(request, () => {});
  await tick();
  expect(demand.poster(request)).toBe(readyImage);
  const next = { ...request, updatedAt: 'two' };
  expect(demand.poster(next)).toBeUndefined();
  expect(demand.poster({ ...request, pagePath: 'pages/other.html' })).toBeUndefined();
  // The gallery's reader is unchanged: it still shows the page's last picture under a newer edit.
  expect(demand.peek(next)).toEqual({ outcome: 'reading', image: readyImage });
  stop();
  const replacement = demand.watch(next, () => {});
  await tick();
  expect(demand.poster(next)).toBe(updatedImage);
  expect(demand.poster(request)).toBeUndefined();
  replacement();
});

it('hydrates a page cover from the picture main already keeps, remembering none of its own and rendering nothing', async () => {
  const rendered: ArtifactPreviewRequest[] = [];
  const asked: ArtifactPreviewRequest[] = [];
  const demand = createPreviewDemand(
    async (input) => { rendered.push(input); return ready; },
    undefined,
    async (input) => { asked.push(input); return ready; },
  );
  expect(demand.poster(request)).toBeUndefined();
  const seen: (string | undefined)[] = [];
  const release = demand.cover(request, () => { seen.push(demand.poster(request)); });
  await tick();

  expect(asked).toEqual([request]);
  expect(rendered).toEqual([]);
  expect(seen).toEqual([readyImage]);
  expect(demand.poster(request)).toBe(readyImage);
  release();
});

it('asks main once while a read is in flight, and again on the next arrival, still rendering nothing', async () => {
  let asks = 0;
  const rendered: string[] = [];
  let answer: ArtifactPreviewResult = { outcome: 'missing' };
  const demand = createPreviewDemand(
    async (input) => { rendered.push(input.pagePath); return ready; },
    undefined,
    async (): Promise<ArtifactPreviewResult> => { asks += 1; return answer; },
  );
  // Two surfaces mounting the same page in one frame are one read, not two.
  const first = demand.cover(request, () => {});
  const second = demand.cover(request, () => {});
  expect(asks).toBe(1);
  await tick();
  first();
  second();
  expect(demand.poster(request)).toBeUndefined();

  // A miss is never remembered: main answers `missing` for a record it only failed to read, and
  // the next arrival at that page has to be able to ask again.
  answer = ready;
  const again = demand.cover(request, () => {});
  await tick();

  expect(asks).toBe(2);
  expect(rendered).toEqual([]);
  expect(demand.poster(request)).toBe(readyImage);
  again();
});

it('never evicts the page a cover is showing, however many others are remembered', async () => {
  const demand = createPreviewDemand(async () => ready, undefined, async () => ready);
  const shown = { ...request, pagePath: 'pages/shown.html' };
  const release = demand.cover(shown, () => {});
  await tick();
  expect(demand.poster(shown)).toBe(readyImage);

  // Past the layer's own cap, which a rail sweep reaches: the shown page must still be there.
  for (let index = 0; index < 120; index += 1) {
    const other = { ...request, pagePath: `pages/other-${String(index)}.html` };
    const stop = demand.cover(other, () => {});
    await tick();
    stop();
  }

  expect(demand.poster(shown)).toBe(readyImage);
  release();
});

it('tells a cover already on screen when a later read lands its page picture', async () => {
  let land: ((value: ArtifactPreviewResult) => void) | undefined;
  const demand = createPreviewDemand(
    () => new Promise((resolve) => { land = resolve; }),
    undefined,
    async (): Promise<ArtifactPreviewResult> => ({ outcome: 'missing' }),
  );
  const seen: (string | undefined)[] = [];
  const release = demand.cover(request, () => { seen.push(demand.poster(request)); });
  await tick();
  expect(seen).toEqual([]);

  // The rail warm's read, which starts after the node is already mounted and showing nothing.
  const warm = demand.watch(request, () => {});
  await tick();
  land?.(ready);
  await tick();

  expect(seen).toEqual([readyImage]);
  warm();
  release();
});

it('stops telling a released cover, and answers an edited revision with its own picture only', async () => {
  const demand = createPreviewDemand(async () => ready, undefined, async () => ready);
  const seen: number[] = [];
  const release = demand.cover(request, () => seen.push(1));
  await tick();
  expect(seen).toEqual([1]);
  release();

  const next = { ...request, updatedAt: 'two' };
  expect(demand.poster(next)).toBeUndefined();
  const second = demand.cover(next, () => seen.push(2));
  await tick();

  expect(seen).toEqual([1, 2]);
  expect(demand.poster(next)).toBe(readyImage);
  expect(demand.poster(request)).toBeUndefined();
  second();
  demand.forget(request.artifactId);
  expect(seen).toEqual([1, 2]);
});

it('drops a held read whose artifact was edited while it was out, and lets the next mount ask again', async () => {
  let land: ((value: ArtifactPreviewResult) => void) | undefined;
  let asks = 0;
  const demand = createPreviewDemand(
    async () => ready,
    undefined,
    (): Promise<ArtifactPreviewResult> => { asks += 1; return new Promise((resolve) => { land = resolve; }); },
  );
  const release = demand.cover(request, () => {});
  expect(asks).toBe(1);

  demand.invalidate(request.artifactId);
  land?.(ready);
  await tick();
  expect(demand.poster(request)).toBeUndefined();

  // The fence is per read, not a page struck off for the session: the next ask still lands its picture.
  const again = demand.cover(request, () => {});
  expect(asks).toBe(2);
  land?.(ready);
  await tick();
  expect(demand.poster(request)).toBe(readyImage);
  release();
  again();
});

it('drops a held read for an artifact the listing dropped while its picture was still decoding', async () => {
  const storage = persistence();
  let decode: (() => void) | undefined;
  const demand = createPreviewDemand(
    async () => ready,
    storage,
    async (): Promise<ArtifactPreviewResult> => {
      // The bridge has answered; `Image.decode` has not, which is the longer half of a held read.
      await new Promise<void>((resolve) => { decode = resolve; });
      return ready;
    },
  );
  const release = demand.cover(request, () => {});
  await tick();

  // Nothing is remembered for it yet, so the read still out is the artifact's only state here.
  demand.retain([]);
  decode?.();
  await tick();

  expect(demand.poster(request)).toBeUndefined();
  storage.hide();
  expect(storage.writes.at(-1)).toEqual([]);
  release();
});

it('drops a watched read for an artifact the listing dropped before it landed', async () => {
  const storage = persistence();
  let land: ((value: ArtifactPreviewResult) => void) | undefined;
  const demand = createPreviewDemand(() => new Promise((resolve) => { land = resolve; }), storage);
  const stop = demand.watch(request, () => {});
  await tick();

  // Its entry is the artifact's only state here: nothing remembered, and no held read out either.
  demand.retain([]);
  land?.(ready);
  await tick();

  expect(demand.poster(request)).toBeUndefined();
  storage.hide();
  expect(storage.writes.at(-1)).toEqual([]);
  stop();
});

it('lets a replacement held read own its page while the deleted one settles first and takes nothing back', async () => {
  const lands: ((value: ArtifactPreviewResult) => void)[] = [];
  const second: ArtifactPreviewResult = { outcome: 'ready', image: 'data:image/png;base64,dHdv' };
  const demand = createPreviewDemand(
    async () => ready,
    undefined,
    (): Promise<ArtifactPreviewResult> => new Promise((resolve) => { lands.push(resolve); }),
  );
  const first = demand.cover(request, () => {});
  demand.forget(request.artifactId);
  // The page is mounted again while the deleted artifact's read is still out.
  const replacement = demand.cover(request, () => {});
  expect(lands).toHaveLength(2);

  // The retired read settles first: the page is not its to take, nor the ask its to give back.
  lands[0]?.(ready);
  await tick();
  expect(demand.poster(request)).toBeUndefined();
  const third = demand.cover(request, () => {});
  expect(lands).toHaveLength(2);

  lands[1]?.(second);
  await tick();
  expect(demand.poster(request)).toBe(updatedImage);
  first();
  replacement();
  third();
});

it('restores page images on a renderer reload and forgets deleted artifacts', async () => {
  const storage = persistence();
  const first = createPreviewDemand(async () => ready, storage);
  const stop = first.watch(request, () => {});
  await tick();
  stop();
  expect(storage.writes).toEqual([]);
  storage.hide();
  await tick();
  const reloaded = createPreviewDemand(async () => ({ outcome: 'unavailable' }), storage);
  const cover = reloaded.cover(request, () => {});
  await tick();
  expect(reloaded.peek(request)).toEqual({ outcome: 'reading', image: 'blob:restored' });
  reloaded.forget(request.artifactId);
  expect(reloaded.peek(request).outcome).toBe('reading');
  storage.hide();
  const afterDeletion = createPreviewDemand(async () => ready, storage);
  const deletedCover = afterDeletion.cover(request, () => {});
  await tick();
  expect(afterDeletion.peek(request)).toEqual({ outcome: 'reading' });
  cover(); deletedCover(); first.retain([]); reloaded.retain([]); afterDeletion.retain([]);
});

it('does not replace the shared fallback with an older request that finishes late', async () => {
  const releases: ((state: ArtifactPreviewResult) => void)[] = [];
  const demand = createPreviewDemand(() => new Promise((resolve) => releases.push(resolve)));
  const first = demand.watch(request, () => {});
  const next = demand.watch({ ...request, updatedAt: 'two' }, () => {});
  await tick();
  const updated: ArtifactPreviewResult = { outcome: 'ready', image: 'data:image/png;base64,dHdv' };
  releases[1]!(updated);
  await tick();
  releases[0]!(ready);
  await tick();
  expect(demand.peek({ ...request, updatedAt: 'three' }).image).toBe(updatedImage);
  first(); next();
});

it('does not read on peek/render, deduplicates demand and caches a revisit', async () => {
  let reads = 0;
  const demand = createPreviewDemand(async () => { reads += 1; return ready; });
  expect(demand.peek(request).outcome).toBe('reading');
  expect(reads).toBe(0);
  const first = demand.watch(request, () => {});
  const second = demand.watch(request, () => {});
  await tick();
  first(); second();
  const revisit = demand.watch(request, () => {});
  expect(demand.peek(request)).toEqual(readyDisplay);
  expect(reads).toBe(1);
  revisit();
});

it('caps active demand and cancels queued offscreen work', async () => {
  const reads: string[] = [];
  const releases: ((value: ArtifactPreviewResult) => void)[] = [];
  const demand = createPreviewDemand((input) => { reads.push(input.pagePath); return new Promise((resolve) => releases.push(resolve)); });
  const stops = Array.from({ length: 20 }, (_, index) => demand.watch({ ...request, pagePath: `pages/${index}.html` }, () => {}));
  await tick();
  expect(reads).toHaveLength(2);
  stops.slice(2).forEach((stop) => stop());
  releases.forEach((release) => release(ready));
  await tick();
  expect(reads).toHaveLength(2);
  stops.slice(0, 2).forEach((stop) => stop());
});

it('never republishes an invalidated in-flight result and preserves page/revision identity', async () => {
  const releases: ((value: ArtifactPreviewResult) => void)[] = [];
  const states: string[] = [];
  const demand = createPreviewDemand(() => new Promise((resolve) => releases.push(resolve)));
  const stop = demand.watch(request, (state) => states.push(state.outcome));
  await tick();
  demand.invalidate(request.artifactId);
  stop();
  const next = demand.watch({ ...request, updatedAt: 'two' }, () => {});
  releases[0]!(ready);
  await tick();
  expect(states).toEqual(['reading', 'reading']);
  expect(demand.peek(request).outcome).toBe('reading');
  expect(demand.peek({ ...request, pagePath: 'pages/other.html', updatedAt: 'two' }).outcome).toBe('reading');
  releases[1]!(ready);
  await tick();
  expect(demand.peek({ ...request, updatedAt: 'two' })).toEqual(readyDisplay);
  next();
});

it('settles synchronous missing-bridge failures and releases both queue slots', async () => {
  let calls = 0;
  const demand = createPreviewDemand(() => {
    calls += 1;
    if (calls <= 2) throw new TypeError('artifactPreview is not a function');
    return Promise.resolve(ready);
  });
  const requests = [0, 1, 2].map((index) => ({ ...request, pagePath: `pages/${index}.html` }));
  const stops = requests.map((input) => demand.watch(input, () => {}));
  await tick();
  expect(demand.peek(requests[0]!).outcome).toBe('unavailable');
  expect(demand.peek(requests[1]!).outcome).toBe('unavailable');
  expect(demand.peek(requests[2]!)).toEqual(readyDisplay);
  expect(calls).toBe(3);
  stops.forEach((stop) => stop());
});

it('retries a failed visible page once without returning stale bytes or polling', async () => {
  let reads = 0;
  const states: string[] = [];
  const demand = createPreviewDemand(async () => ++reads === 1 ? { outcome: 'unavailable' } : ready);
  const stop = demand.watch(request, (state) => states.push(state.outcome));
  await tick();
  demand.retry(request);
  demand.retry(request);
  await tick();
  expect(reads).toBe(2);
  expect(states).toEqual(['reading', 'unavailable', 'reading', 'ready']);
  expect(demand.peek(request)).toEqual(readyDisplay);
  stop();
});

it('publishes a decoded object URL immediately without waiting for an idle Blob write', async () => {
  let decoded = (): void => {};
  const resources = managedImages(() => new Promise<void>((resolve) => { decoded = resolve; }));
  const saved = persistence();
  const demand = createDemand(async () => ready, saved.storage, undefined, resources.images, saved.schedule);
  const states: string[] = [];
  const stop = demand.watch(request, (state) => states.push(state.outcome));
  await tick();
  expect(demand.peek(request)).toEqual({ outcome: 'reading' });
  expect(resources.created[0]).toStartWith('blob:');
  decoded();
  await tick();
  expect(states).toEqual(['reading', 'ready']);
  expect(demand.peek(request)).toEqual({ outcome: 'ready', image: resources.created[0] });
  expect(saved.writes).toEqual([]);
  expect(saved.idle.size).toBe(1);
  saved.hide();
  expect(saved.writes).toHaveLength(1);
  const picture = saved.writes[0]![0]!;
  expect(Object.keys(picture).sort()).toEqual(['blob', 'request']);
  expect(picture.blob.type).toBe('image/png');
  expect(await picture.blob.text()).toBe('foo');
  stop(); demand.retain([]);
  expect(resources.revoked).toEqual(resources.created);
});

it('coalesces a burst of ready pages into one idle snapshot of Blobs', async () => {
  const saved = persistence();
  const resources = managedImages();
  const demand = createDemand(async () => ready, saved.storage, undefined, resources.images, saved.schedule);
  const stops = Array.from({ length: 5 }, (_, index) => demand.watch({ ...request, pagePath: `pages/burst-${index}.html` }, () => {}));
  await tick();
  expect(saved.writes).toEqual([]);
  expect(saved.idle.size).toBe(1);
  for (const idle of saved.idle) idle();
  expect(saved.writes).toHaveLength(1);
  expect(saved.writes[0]).toHaveLength(5);
  expect(saved.writes[0]!.every((picture) => picture.blob instanceof Blob)).toBe(true);
  saved.hide();
  expect(saved.writes).toHaveLength(1);
  stops.forEach((stop) => stop()); demand.retain([]);
});

it('cancels an unobserved decode without publishing or leaking its object URL', async () => {
  let decoded = (): void => {};
  const resources = managedImages(() => new Promise<void>((resolve) => { decoded = resolve; }));
  const demand = createDemand(async () => ready, undefined, undefined, resources.images);
  const states: string[] = [];
  const stop = demand.watch(request, (state) => states.push(state.outcome));
  await tick();
  stop();
  decoded();
  await tick();
  expect(states).toEqual(['reading']);
  expect(demand.poster(request)).toBeUndefined();
  expect(resources.revoked).toEqual(resources.created);
  demand.retain([]);
  expect(resources.revoked).toHaveLength(1);
});

it('fences an invalidated decode while the replacement request owns the same page', async () => {
  const decodes: (() => void)[] = [];
  const resources = managedImages(() => new Promise<void>((resolve) => decodes.push(resolve)));
  const demand = createDemand(async () => ready, undefined, undefined, resources.images);
  const first = demand.watch(request, () => {});
  await tick();
  demand.invalidate(request.artifactId);
  const replacement = { ...request, updatedAt: 'two' };
  const second = demand.watch(replacement, () => {});
  await tick();
  decodes[1]!();
  await tick();
  const image = demand.poster(replacement);
  expect(image).toBe(resources.created[1]);
  decodes[0]!();
  await tick();
  expect(demand.poster(replacement)).toBe(image);
  expect(resources.revoked).toEqual([resources.created[0]!]);
  first(); second(); demand.retain([]);
  expect(resources.revoked).toEqual(resources.created);
});

it('keeps a shared held decode until its last cover releases it', async () => {
  let decoded = (): void => {};
  const resources = managedImages(() => new Promise<void>((resolve) => { decoded = resolve; }));
  let reads = 0;
  const demand = createDemand(async () => ready, undefined, async () => { reads += 1; return ready; }, resources.images);
  const first = demand.cover(request, () => {});
  const second = demand.cover(request, () => {});
  await tick();
  first();
  decoded();
  await tick();
  expect(reads).toBe(1);
  expect(demand.poster(request)).toBe(resources.created[0]);
  expect(resources.revoked).toEqual([]);
  second(); demand.forget(request.artifactId); demand.retain([]);
  expect(resources.revoked).toEqual(resources.created);
});

it('retires a released held decode without clearing the replacement held owner', async () => {
  const decodes: (() => void)[] = [];
  const resources = managedImages(() => new Promise<void>((resolve) => decodes.push(resolve)));
  let reads = 0;
  const demand = createDemand(async () => ready, undefined, async () => { reads += 1; return ready; }, resources.images);
  const first = demand.cover(request, () => {});
  await tick();
  first();
  const second = demand.cover(request, () => {});
  await tick();
  decodes[0]!();
  await tick();
  const third = demand.cover(request, () => {});
  expect(reads).toBe(2);
  expect(demand.poster(request)).toBeUndefined();
  decodes[1]!();
  await tick();
  expect(demand.poster(request)).toBe(resources.created[1]);
  second(); third(); demand.retain([]);
  expect(resources.revoked).toEqual(resources.created);
});

it('settles decode failures and releases both render queue slots', async () => {
  let decodes = 0;
  const resources = managedImages(async () => { if (++decodes <= 2) throw new Error('Unreadable preview'); });
  const demand = createDemand(async () => ready, undefined, undefined, resources.images);
  const requests = [0, 1, 2].map((index) => ({ ...request, pagePath: `pages/decode-${index}.html` }));
  const stops = requests.map((input) => demand.watch(input, () => {}));
  await tick();
  expect(requests.map((input) => demand.peek(input).outcome)).toEqual(['unavailable', 'unavailable', 'ready']);
  expect(resources.revoked).toEqual(resources.created.slice(0, 2));
  stops.forEach((stop) => stop()); demand.retain([]);
  expect(resources.revoked).toEqual(resources.created);
});

it('does not revoke an older ready entry when its shared page fallback is replaced', async () => {
  const resources = managedImages();
  const demand = createDemand(async () => ready, undefined, async () => ready, resources.images);
  const stop = demand.watch(request, () => {});
  await tick();
  const original = demand.peek(request).image;
  const replacement = { ...request, updatedAt: 'two' };
  const release = demand.cover(replacement, () => {});
  await tick();
  expect(demand.poster(replacement)).not.toBe(original);
  expect(demand.peek(request).image).toBe(original);
  expect(resources.revoked).toEqual([]);
  demand.invalidate(request.artifactId);
  expect(resources.revoked).toEqual([original!]);
  stop(); release(); demand.retain([]);
  expect(resources.revoked).toEqual(resources.created);
});

it('does not restore or persist an artifact deleted while durable reload was pending', async () => {
  let loaded = (_pictures: readonly SavedPreview[]): void => {};
  const saved = persistence();
  saved.storage.load = () => new Promise((resolve) => { loaded = resolve; });
  const resources = managedImages();
  const demand = createDemand(async () => ready, saved.storage, undefined, resources.images, saved.schedule);
  const cover = demand.cover(request, () => {});
  await tick();
  demand.retain([]);
  loaded([{ request, blob: previewBlob(ready.image) }]);
  await tick();
  expect(demand.peek(request)).toEqual({ outcome: 'reading' });
  expect(resources.created).toEqual([]);
  saved.hide();
  expect(saved.writes).toEqual([[]]);
  cover(); demand.retain([]);
});

it('never overwrites a newer ready page with a reload picture still decoding', async () => {
  let decoded = (): void => {};
  let decodes = 0;
  const resources = managedImages(() => ++decodes === 1 ? new Promise<void>((resolve) => { decoded = resolve; }) : Promise.resolve());
  const saved = persistence([{ request, blob: previewBlob(ready.image) }]);
  const demand = createDemand(async () => ready, saved.storage, undefined, resources.images, saved.schedule);
  const cover = demand.cover(request, () => {});
  await tick();
  const replacement = { ...request, updatedAt: 'two' };
  const stop = demand.watch(replacement, () => {});
  await tick();
  const image = demand.poster(replacement);
  expect(image).toBe(resources.created[1]);
  decoded();
  await tick();
  expect(demand.poster(replacement)).toBe(image);
  expect(resources.revoked).toEqual([resources.created[0]!]);
  stop(); cover(); demand.retain([]);
});

it('cancels queued and decoding operations when the listing drops every artifact, releasing each URL once', async () => {
  const decodes: (() => void)[] = [];
  const resources = managedImages(() => new Promise<void>((resolve) => decodes.push(resolve)));
  let reads = 0;
  const demand = createDemand(async () => { reads += 1; return ready; }, undefined, undefined, resources.images);
  const stops = [0, 1, 2].map((index) => demand.watch({ ...request, pagePath: `pages/dropped-${index}.html` }, () => {}));
  await tick();
  demand.retain([]);
  decodes.forEach((decode) => decode());
  await tick();
  expect(reads).toBe(2);
  expect(resources.revoked).toEqual(resources.created);
  stops.forEach((stop) => stop());
  expect(resources.revoked).toHaveLength(2);
});

it('bounds idle persistence by Blob bytes instead of object URL length', async () => {
  const saved = persistence();
  const resources = managedImages();
  const blob = new Blob([new Uint8Array(2 * 1024 * 1024)], { type: 'image/png' });
  const demand = createDemand(async () => ready, saved.storage, undefined, {
    ...resources.images,
    create: () => resources.images.create(blob),
  }, saved.schedule);
  const requests = [0, 1, 2].map((index) => ({ ...request, pagePath: `pages/large-${index}.html` }));
  const stops = requests.map((input) => demand.watch(input, () => {}));
  await tick();
  saved.hide();
  const pictures = saved.writes[0]!;
  expect(pictures.map((picture) => picture.request)).toEqual(requests.slice(1));
  expect(pictures.reduce((bytes, picture) => bytes + picture.blob.size, 0)).toBe(4 * 1024 * 1024);
  stops.forEach((stop) => stop()); demand.retain([]);
});

it('revokes an evicted URL only after its entry and shared page both let go', async () => {
  const resources = managedImages();
  const demand = createDemand(async () => ready, undefined, undefined, resources.images);
  for (let index = 0; index < 100; index += 1) {
    const stop = demand.watch({ ...request, pagePath: `pages/evicted-${index}.html` }, () => {});
    await tick();
    stop();
  }
  expect(resources.revoked).toEqual(resources.created.slice(0, 4));
  demand.retain([]);
  expect(new Set(resources.revoked).size).toBe(100);
  expect(resources.revoked).toHaveLength(100);
});

it('cancels a read before dispatch and lets a later watch own a fresh attempt', async () => {
  const resources = managedImages();
  let reads = 0;
  const demand = createDemand(async () => { reads += 1; return ready; }, undefined, undefined, resources.images);
  const stop = demand.watch(request, () => {});
  stop();
  await tick();
  expect(reads).toBe(0);
  const again = demand.watch(request, () => {});
  await tick();
  expect(reads).toBe(1);
  expect(demand.peek(request).outcome).toBe('ready');
  again(); demand.retain([]);
});

it('does not remember a synchronous held-bridge refusal as a permanent miss', async () => {
  const resources = managedImages();
  let reads = 0;
  const demand = createDemand(async () => ready, undefined, () => {
    if (++reads === 1) throw new Error('Bridge unavailable');
    return Promise.resolve(ready);
  }, resources.images);
  const first = demand.cover(request, () => {});
  expect(demand.poster(request)).toBeUndefined();
  const second = demand.cover(request, () => {});
  await tick();
  expect(reads).toBe(2);
  expect(demand.poster(request)).toBe(resources.created[0]);
  first(); second(); demand.retain([]);
});

it('loads durable Blobs only on demand and decodes only the requested page', async () => {
  const requests = [0, 1, 2].map((index) => ({ ...request, pagePath: `pages/stored-${index}.html` }));
  const saved = persistence(requests.map((request) => ({ request, blob: previewBlob(ready.image) })));
  let loads = 0;
  const load = saved.storage.load;
  saved.storage.load = () => { loads += 1; return load(); };
  const resources = managedImages();
  const demand = createDemand(async () => ready, saved.storage, undefined, resources.images, saved.schedule);
  expect(demand.peek(requests[0]!)).toEqual({ outcome: 'reading' });
  expect(demand.poster(requests[0]!)).toBeUndefined();
  await tick();
  expect(loads).toBe(0);
  expect(resources.created).toEqual([]);
  const first = demand.cover(requests[0]!, () => {});
  await tick();
  expect(loads).toBe(1);
  expect(resources.created).toHaveLength(1);
  expect(demand.poster(requests[0]!)).toBe(resources.created[0]);
  expect(demand.poster(requests[1]!)).toBeUndefined();
  expect(demand.poster(requests[2]!)).toBeUndefined();
  expect(saved.writes).toEqual([]);
  const fresh = { ...request, pagePath: 'pages/fresh.html' };
  const stop = demand.watch(fresh, () => {});
  await tick();
  saved.hide();
  expect(resources.created).toHaveLength(2);
  expect(saved.writes[0]!.map((held) => held.request)).toEqual([requests[1]!, requests[2]!, requests[0]!, fresh]);
  expect(saved.writes[0]!.every((held) => held.blob instanceof Blob)).toBe(true);
  first(); stop(); demand.retain([]);
});

it('does not decode a loaded page whose demand was released before the catalog arrived', async () => {
  const loaded = Promise.withResolvers<readonly SavedPreview[]>();
  const saved = persistence();
  let loads = 0;
  saved.storage.load = () => { loads += 1; return loaded.promise; };
  const resources = managedImages();
  const demand = createDemand(async () => ready, saved.storage, undefined, resources.images, saved.schedule);
  const stop = demand.cover(request, () => {});
  await tick();
  stop();
  loaded.resolve([{ request, blob: previewBlob(ready.image) }]);
  await tick();
  expect(resources.created).toEqual([]);
  const again = demand.cover(request, () => {});
  await tick();
  expect(loads).toBe(1);
  expect(demand.poster(request)).toBe(resources.created[0]);
  expect(resources.created).toHaveLength(1);
  again(); demand.retain([]);
});

it('lets a replacement restore decode keep ownership when a cancelled decode settles late', async () => {
  const decodes: (() => void)[] = [];
  const resources = managedImages(() => new Promise<void>((resolve) => decodes.push(resolve)));
  const saved = persistence([{ request, blob: previewBlob(ready.image) }]);
  const demand = createDemand(async () => ready, saved.storage, undefined, resources.images, saved.schedule);
  const first = demand.cover(request, () => {});
  await tick();
  first();
  expect(resources.revoked).toEqual([resources.created[0]!]);
  const second = demand.cover(request, () => {});
  await tick();
  decodes[0]!();
  await tick();
  const third = demand.cover(request, () => {});
  expect(resources.created).toHaveLength(2);
  expect(demand.poster(request)).toBeUndefined();
  decodes[1]!();
  await tick();
  expect(demand.poster(request)).toBe(resources.created[1]);
  second(); third(); demand.retain([]);
  expect(resources.revoked).toEqual(resources.created);
});

it('resumes a deferred snapshot after a pending catalog load without dropping untouched pages', async () => {
  const loaded = Promise.withResolvers<readonly SavedPreview[]>();
  const saved = persistence();
  saved.storage.load = () => loaded.promise;
  const resources = managedImages();
  const demand = createDemand(async () => ready, saved.storage, undefined, resources.images, saved.schedule);
  const stop = demand.watch(request, () => {});
  await tick();
  for (const idle of saved.idle) idle();
  expect(saved.writes).toEqual([]);
  expect(saved.idle.size).toBe(0);
  const untouched = { ...request, pagePath: 'pages/untouched.html' };
  loaded.resolve([{ request: untouched, blob: previewBlob(ready.image) }]);
  await tick();
  expect(saved.idle.size).toBe(1);
  saved.hide();
  expect(saved.writes[0]!.map((held) => held.request)).toEqual([untouched, request]);
  expect(resources.created).toHaveLength(1);
  stop(); demand.retain([]);
});

it('keeps an undecoded durable page as a held fallback across a content edit without promoting its revision', async () => {
  const saved = persistence([{ request, blob: previewBlob(ready.image) }]);
  const resources = managedImages();
  const demand = createDemand(async () => ({ outcome: 'unavailable' }), saved.storage, undefined, resources.images, saved.schedule);
  demand.invalidate(request.artifactId);
  const next = { ...request, updatedAt: 'two' };
  const cover = demand.cover(next, () => {});
  await tick();
  expect(resources.created).toHaveLength(1);
  const image = resources.created[0]!;
  expect(demand.peek(next)).toEqual({ outcome: 'reading', image });
  expect(demand.poster(next)).toBeUndefined();
  expect(demand.poster(request)).toBe(image);
  const stop = demand.watch(next, () => {});
  await tick();
  expect(demand.peek(next)).toEqual({ outcome: 'unavailable', image });
  expect(demand.poster(next)).toBeUndefined();
  cover(); stop(); demand.retain([]);
  expect(resources.revoked).toEqual([image]);
});

/** A newer read of the same page takes the page's own claim on the first picture, leaving one entry its only owner. */
async function soleOwner(resources: ReturnType<typeof managedImages>) {
  const updated: ArtifactPreviewResult = { outcome: 'ready', image: 'data:image/png;base64,dHdv' };
  let reads = 0;
  const demand = createDemand(async () => (++reads === 1 ? ready : updated), undefined, undefined, resources.images);
  const liveWhenTold: boolean[] = [];
  const stop = demand.watch(request, (state) => {
    if (state.outcome === 'reading') liveWhenTold.push(!resources.revoked.includes(resources.created[0]!));
  });
  await tick();
  const unwatch = demand.watch({ ...request, updatedAt: 'two' }, () => {});
  await tick();
  expect(resources.created).toHaveLength(2);
  expect(resources.revoked).toEqual([]);
  liveWhenTold.length = 0;
  return { demand, liveWhenTold, stop: () => { unwatch(); stop(); demand.retain([]); } };
}

it('tells a listener its picture is gone before revoking the URL it is still showing', async () => {
  const resources = managedImages();
  const { demand, liveWhenTold, stop } = await soleOwner(resources);

  demand.invalidate(request.artifactId);

  expect(resources.revoked).toEqual([resources.created[0]!]);
  expect(liveWhenTold).toEqual([true]);
  stop();
});

it('keeps a retried page readable until its listener has been told the read restarted', async () => {
  const resources = managedImages();
  const { demand, liveWhenTold, stop } = await soleOwner(resources);

  demand.retry(request);

  expect(resources.revoked).toEqual([resources.created[0]!]);
  expect(liveWhenTold).toEqual([true]);
  stop();
});
