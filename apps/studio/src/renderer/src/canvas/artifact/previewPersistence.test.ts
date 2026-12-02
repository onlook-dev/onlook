import { afterEach, expect, it } from 'bun:test';
import { createPreviewWriter, previewStorage, type PreviewSchedule, type PreviewStorage, type SavedPreview } from './previewPersistence.js';

const picture: SavedPreview = {
  request: { artifactId: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb', pagePath: 'pages/sketch.html', updatedAt: 'one' },
  blob: new Blob(['preview'], { type: 'image/png' }),
};
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const cleanup: (() => void)[] = [];
afterEach(() => { for (const restore of cleanup.splice(0)) restore(); });

function databaseFixture() {
  let opens = 0;
  let closes = 0;
  let saved: readonly SavedPreview[] = [];
  const transactions: { mode: IDBTransactionMode; oncomplete: (() => void) | null }[] = [];
  const database = {
    onversionchange: null as (() => void) | null,
    onclose: null as (() => void) | null,
    close: () => { closes += 1; },
    createObjectStore: () => {},
    transaction: (_name: string, mode: IDBTransactionMode) => {
      const transaction = {
        mode,
        oncomplete: null as (() => void) | null,
        objectStore: () => ({
          get: () => ({ result: structuredClone(saved) }),
          put: (pictures: readonly SavedPreview[]) => { saved = structuredClone(pictures); return { result: 'held' }; },
        }),
      };
      transactions.push(transaction);
      return transaction;
    },
  };
  const request = {
    result: database,
    error: null as DOMException | null,
    onupgradeneeded: null as (() => void) | null,
    onsuccess: null as (() => void) | null,
    onerror: null as (() => void) | null,
    onblocked: null as (() => void) | null,
  };
  const factory = { open: () => { opens += 1; return request; } };
  const own = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: factory });
  cleanup.push(() => {
    if (own) Object.defineProperty(globalThis, 'indexedDB', own);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
  });
  return { request, database, factory, transactions, opens: () => opens, closes: () => closes };
}

function scheduler() {
  const idle = new Set<() => void>();
  const pagehide = new Set<() => void>();
  const schedule: PreviewSchedule = {
    idle: (callback) => { idle.add(callback); return () => { idle.delete(callback); }; },
    pagehide: (callback) => { pagehide.add(callback); return () => { pagehide.delete(callback); }; },
  };
  return {
    schedule, idle, pagehide,
    flush: () => { for (const callback of idle) callback(); },
    hide: () => { for (const callback of pagehide) callback(); },
  };
}

it('takes one latest snapshot at idle and cancels that idle on pagehide', async () => {
  const scheduled = scheduler();
  const writes: (readonly SavedPreview[])[] = [];
  let current: SavedPreview[] = [];
  let snapshots = 0;
  const writer = createPreviewWriter({ load: async () => [], save: async (saved) => { writes.push(saved); } },
    () => { snapshots += 1; return current; }, scheduled.schedule);
  writer.changed(); writer.changed();
  current = [picture];
  expect(snapshots).toBe(0);
  expect(scheduled.idle.size).toBe(1);
  scheduled.hide();
  expect(writes).toEqual([[picture]]);
  expect(snapshots).toBe(1);
  expect(scheduled.idle.size).toBe(0);
  await tick();
  scheduled.hide();
  expect(writes).toHaveLength(1);
  writer.dispose();
  expect(scheduled.pagehide.size).toBe(0);
});

it('starts a deletion write at pagehide even while an older snapshot is still committing', async () => {
  const scheduled = scheduler();
  const writes: { pictures: readonly SavedPreview[]; resolve: () => void; reject: () => void }[] = [];
  let current = [picture];
  const storage: PreviewStorage = {
    load: async () => [],
    save: (pictures) => new Promise<void>((resolve, reject) => { writes.push({ pictures, resolve, reject: () => reject(new Error('Write failed')) }); }),
  };
  const writer = createPreviewWriter(storage, () => current, scheduled.schedule);
  writer.changed(); scheduled.flush();
  current = [];
  writer.changed(); scheduled.hide();
  expect(writes.map((write) => write.pictures)).toEqual([[picture], []]);
  writes[1]!.resolve();
  writes[0]!.reject();
  await tick();
  scheduled.hide();
  expect(writes).toHaveLength(2);
  writer.dispose();
});

it('keeps failed persistence dirty for pagehide without retry polling', async () => {
  const scheduled = scheduler();
  let attempts = 0;
  const writes: (readonly SavedPreview[])[] = [];
  const writer = createPreviewWriter({
    load: async () => [],
    save: async (saved) => {
      attempts += 1;
      if (attempts === 1) throw new Error('Storage unavailable');
      writes.push(saved);
    },
  }, () => [picture], scheduled.schedule);
  writer.changed(); scheduled.flush();
  await tick();
  expect(attempts).toBe(1);
  expect(scheduled.idle.size).toBe(0);
  scheduled.hide();
  expect(attempts).toBe(2);
  expect(writes).toEqual([[picture]]);
  writer.dispose();
});

it('does not let a completed older write consume a newly scheduled change', async () => {
  const scheduled = scheduler();
  const completions: (() => void)[] = [];
  const writes: (readonly SavedPreview[])[] = [];
  let current = [picture];
  const writer = createPreviewWriter({
    load: async () => [],
    save: (saved) => { writes.push(saved); return new Promise<void>((resolve) => completions.push(resolve)); },
  }, () => current, scheduled.schedule);
  writer.changed(); scheduled.flush();
  current = [];
  writer.changed();
  completions[0]!();
  await tick();
  expect(scheduled.idle.size).toBe(1);
  scheduled.flush();
  expect(writes).toEqual([[picture], []]);
  writer.dispose();
  completions[1]!();
  await tick();
  expect(scheduled.idle.size).toBe(0);
  expect(scheduled.pagehide.size).toBe(0);
});

it('retains pending data after a synchronous storage refusal and flushes once on disposal', () => {
  const scheduled = scheduler();
  let calls = 0;
  const writes: (readonly SavedPreview[])[] = [];
  const writer = createPreviewWriter({
    load: async () => [],
    save: (saved) => {
      calls += 1;
      if (calls === 1) throw new Error('Storage closed');
      writes.push(saved);
      return Promise.resolve();
    },
  }, () => [picture], scheduled.schedule);
  writer.changed(); scheduled.flush();
  writer.dispose(); writer.dispose(); writer.changed(); scheduled.hide();
  expect(calls).toBe(2);
  expect(writes).toEqual([[picture]]);
  expect(scheduled.idle.size).toBe(0);
  expect(scheduled.pagehide.size).toBe(0);
});

it.each(['resolve', 'reject'] as const)('ignores an older write %s while the newer version is still writing', async (outcome) => {
  const scheduled = scheduler();
  const writes: { pictures: readonly SavedPreview[]; resolve: () => void; reject: () => void }[] = [];
  let current = [picture];
  const writer = createPreviewWriter({
    load: async () => [],
    save: (pictures) => new Promise<void>((resolve, reject) => {
      writes.push({ pictures, resolve, reject: () => reject(new Error('Write failed')) });
    }),
  }, () => current, scheduled.schedule);
  writer.changed(); scheduled.flush();
  current = [];
  writer.changed(); scheduled.flush();
  writes[0]![outcome]();
  await tick();
  scheduled.hide();
  expect(writes).toHaveLength(2);
  writes[1]!.reject();
  await tick();
  scheduled.hide();
  expect(writes.map((write) => write.pictures)).toEqual([[picture], [], []]);
  writes[2]!.resolve();
  await tick();
  writer.dispose();
});

it('opens IDB only when used, shares opening, and restores stored Blobs', async () => {
  const fixture = databaseFixture();
  const storage = previewStorage()!;
  expect(fixture.opens()).toBe(0);
  const loading = storage.load();
  const saving = storage.save([picture]);
  expect(fixture.opens()).toBe(1);
  expect(fixture.transactions).toHaveLength(0);
  fixture.request.onsuccess!();
  await tick();
  expect(fixture.transactions.map((transaction) => transaction.mode)).toEqual(['readonly', 'readwrite']);
  for (const transaction of fixture.transactions) transaction.oncomplete!();
  expect(await loading).toEqual([]);
  await saving;
  const reloaded = storage.load();
  fixture.transactions[2]!.oncomplete!();
  const restored = await reloaded;
  expect(restored[0]!.request).toEqual(picture.request);
  expect(restored[0]!.blob).toBeInstanceOf(Blob);
  expect(await restored[0]!.blob.text()).toBe('preview');
  expect(fixture.opens()).toBe(1);
});

it('starts a pagehide transaction synchronously once IDB is open', async () => {
  const fixture = databaseFixture();
  const storage = previewStorage()!;
  const loading = storage.load();
  fixture.request.onsuccess!();
  await tick();
  fixture.transactions[0]!.oncomplete!();
  await loading;
  const scheduled = scheduler();
  const writer = createPreviewWriter(storage, () => [picture], scheduled.schedule);
  writer.changed(); scheduled.hide();
  expect(fixture.transactions.map((transaction) => transaction.mode)).toEqual(['readonly', 'readwrite']);
  fixture.transactions[1]!.oncomplete!();
  await tick();
  writer.dispose();
});

it.each(['onversionchange', 'onclose'] as const)('does not reuse a closed IDB connection after %s', async (event) => {
  const fixture = databaseFixture();
  const storage = previewStorage()!;
  const loading = storage.load();
  fixture.request.onsuccess!();
  await tick();
  fixture.transactions[0]!.oncomplete!();
  await loading;
  fixture.database[event]!();
  await expect(storage.save([picture])).rejects.toThrow('Preview storage closed');
  await expect(storage.load()).rejects.toThrow('Preview storage closed');
  expect(fixture.transactions).toHaveLength(1);
  expect(fixture.opens()).toBe(1);
  expect(fixture.closes()).toBe(event === 'onversionchange' ? 1 : 0);
});

it('closes a late successful IDB open whose blocked owner already failed', async () => {
  const fixture = databaseFixture();
  const storage = previewStorage()!;
  const loading = storage.load();
  fixture.request.onblocked!();
  await expect(loading).rejects.toThrow('Preview storage blocked');
  fixture.request.onsuccess!();
  expect(fixture.closes()).toBe(1);
  expect(fixture.transactions).toHaveLength(0);
  await expect(storage.save([picture])).rejects.toThrow('Preview storage blocked');
});

it('settles a synchronous IDB refusal without retaining an opening promise', async () => {
  const fixture = databaseFixture();
  let calls = 0;
  fixture.factory.open = () => { calls += 1; throw new Error('Storage denied'); };
  const storage = previewStorage()!;
  await expect(storage.load()).rejects.toThrow('Storage denied');
  await expect(storage.save([picture])).rejects.toThrow('Storage denied');
  expect(calls).toBe(1);
  expect(fixture.transactions).toHaveLength(0);
});

it('rejects both opening consumers when IDB reports an error', async () => {
  const fixture = databaseFixture();
  const storage = previewStorage()!;
  const loading = storage.load();
  const saving = storage.save([picture]);
  fixture.request.error = new DOMException('Storage denied', 'SecurityError');
  fixture.request.onerror!();
  const results = await Promise.allSettled([loading, saving]);
  expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
  await expect(storage.load()).rejects.toThrow('Storage denied');
  expect(fixture.opens()).toBe(1);
  expect(fixture.transactions).toHaveLength(0);
});

it('does not start a queued transaction if IDB closes before its opening promise resumes', async () => {
  const fixture = databaseFixture();
  const storage = previewStorage()!;
  const loading = storage.load();
  fixture.request.onsuccess!();
  fixture.database.onversionchange!();
  await expect(loading).rejects.toThrow('Preview storage closed');
  expect(fixture.closes()).toBe(1);
  expect(fixture.transactions).toHaveLength(0);
});
