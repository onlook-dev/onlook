import { describe, expect, test } from 'bun:test';
import { createPictureLoads, PICTURE_WAIT_MS } from './nextTaskPictures.js';
import { createImageCache } from './imageCache.js';

function harness(settled: Record<string, string | null> = {}) {
  const answers = new Map<string, (url: string | null) => void>();
  const timers: { ms: number; run: () => void }[] = [];
  const asked: string[] = [];
  const loads = createPictureLoads({
    resolve: ({ id }) => {
      asked.push(id);
      return new Promise((resolve) => answers.set(id, resolve));
    },
    peek: ({ id }) => settled[id],
    schedule: (ms, run) => timers.push({ ms, run }),
  });
  const answer = async (id: string, url: string | null) => {
    answers.get(id)!(url);
    await Promise.resolve();
  };
  return { loads, asked, timers, answer };
}

describe('loading the clips a next-tasks card pictures (ONL-2977)', () => {
  test('reloads a usable clip on Project A to B to A and notifies subscribers on clear', async () => {
    const cache = createImageCache(async () => ({ bytes: new Uint8Array([1]), mediaType: 'image/png' }));
    const loads = createPictureLoads({ ...cache, schedule: () => undefined });
    const clips = [{ id: 'clip-a', ended: true }];
    let heard = 0;
    loads.subscribe(() => { heard += 1; });
    loads.track(clips);
    await cache.resolve({ id: 'clip-a' });
    await Promise.resolve();
    const oldUrl = loads.clips().read('clip-a');
    expect(oldUrl).toStartWith('blob:');
    const beforeClear = heard;
    cache.clear();
    expect(heard).toBe(beforeClear + 1);
    expect(loads.clips().read('clip-a')).toBeUndefined();
    await expect(fetch(oldUrl!)).rejects.toThrow();
    loads.track([{ id: 'clip-b', ended: true }]);
    await cache.resolve({ id: 'clip-b' });
    cache.clear();
    loads.track(clips);
    await cache.resolve({ id: 'clip-a' });
    await Promise.resolve();
    const url = loads.clips().read('clip-a');
    expect(url).toStartWith('blob:');
    expect(url).not.toBe(oldUrl);
    expect((await fetch(url!)).ok).toBe(true);
    loads.track([]);
    cache.clear();
  });

  test('ignores old read completions and timeouts after clear and reacquisition of the same id', async () => {
    const answers: ((url: string | null) => void)[] = [];
    const timers: (() => void)[] = [];
    let clear: () => void = () => undefined;
    let owners = 0;
    const loads = createPictureLoads({
      peek: () => undefined,
      resolve: () => new Promise((resolve) => { answers.push(resolve); }),
      retain: () => { owners += 1; return () => { owners -= 1; }; },
      subscribeClear: (listener) => { clear = listener; return () => undefined; },
      schedule: (_, run) => { timers.push(run); },
    });
    loads.track([{ id: 'clip', ended: true }]);
    clear();
    loads.track([{ id: 'clip', ended: true }]);
    timers[0]!();
    answers[0]!('blob:old');
    await Promise.resolve();
    expect(loads.clips().read('clip')).toBeUndefined();
    expect(owners).toBe(1);
    answers[1]!('blob:new');
    await Promise.resolve();
    expect(loads.clips().read('clip')).toBe('blob:new');
    loads.track([]);
    expect(owners).toBe(0);
  });

  test('releases clips removed from the transcript or given up as text', () => {
    let owners = 0;
    const timers: (() => void)[] = [];
    const loads = createPictureLoads({
      peek: () => undefined,
      resolve: () => new Promise(() => undefined),
      retain: () => { owners += 1; return () => { owners -= 1; }; },
      schedule: (_, run) => { timers.push(run); },
    });
    loads.track([{ id: 'first', ended: true }, { id: 'second', ended: true }]);
    expect(owners).toBe(2);
    loads.track([{ id: 'second', ended: true }]);
    expect(owners).toBe(1);
    timers[0]!();
    expect(loads.clips().read('second')).toBeUndefined();
    timers[1]!();
    expect(loads.clips().read('second')).toBeNull();
    expect(owners).toBe(0);
  });

  test('starts a clip loading as soon as its call answers, before the turn ends, and asks once', () => {
    const { loads, asked, timers } = harness();
    loads.track([{ id: 'c1', ended: false }]);
    loads.track([{ id: 'c1', ended: false }]);
    expect(asked).toEqual(['c1']);
    expect(loads.clips().read('c1')).toBeUndefined();
    expect(timers).toEqual([]);
  });

  test('shows the clip once its bytes arrive, and text where they are gone', async () => {
    const { loads, answer } = harness();
    loads.track([{ id: 'c1', ended: true }, { id: 'c2', ended: true }]);
    await answer('c1', 'blob:c1');
    await answer('c2', null);
    expect(loads.clips().read('c1')).toBe('blob:c1');
    expect(loads.clips().read('c2')).toBeNull();
  });

  test('gives a clip up for text a bounded wait past the turn’s end, and keeps it text when the bytes come later', async () => {
    const { loads, timers, answer } = harness();
    loads.track([{ id: 'c1', ended: false }]);
    loads.track([{ id: 'c1', ended: true }]);
    expect(timers.map((timer) => timer.ms)).toEqual([PICTURE_WAIT_MS]);
    timers[0]!.run();
    expect(loads.clips().read('c1')).toBeNull();
    await answer('c1', 'blob:c1');
    expect(loads.clips().read('c1')).toBeNull();
  });

  test('reads a clip already loaded elsewhere at once, so a card drawn again never waits', () => {
    const { loads, asked, timers } = harness({ c1: 'blob:c1' });
    expect(loads.clips().read('c1')).toBe('blob:c1');
    loads.track([{ id: 'c1', ended: true }]);
    expect(asked).toEqual([]);
    expect(timers).toEqual([]);
  });

  test('tells its readers each time a clip settles, and hands each a value of its own (ONL-3771)', async () => {
    const { loads, timers, answer } = harness();
    let heard = 0;
    loads.subscribe(() => (heard += 1));
    const first = loads.clips();
    loads.track([{ id: 'c1', ended: true }, { id: 'c2', ended: true }]);
    expect(loads.clips()).toBe(first);
    await answer('c1', 'blob:c1');
    const second = loads.clips();
    timers[1]!.run();
    expect(heard).toBe(2);
    expect(new Set([first, second, loads.clips()]).size).toBe(3);
    // The reader goes with it: a view memoized on `read` alone would otherwise hold the answer it first read.
    expect(new Set([first.read, second.read, loads.clips().read]).size).toBe(3);
  });
});
