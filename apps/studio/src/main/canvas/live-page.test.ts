import { describe, expect, it } from 'bun:test';
import type { FrameFacts } from '@studio/events';
import { livePageWait, type LivePageWait } from './live-page.js';
import type { FrameMirrorReader, FrameMirrorWatcher } from './mirror.js';

interface Seam {
  waitFor(options?: { frameId?: string; limitMs?: number; signal?: AbortSignal; open?: () => boolean; waited?: (ms: number) => void }): LivePageWait;
  reports(docId: string, facts: FrameFacts): void;
  watching(): number;
}

function pretendMirror(): Seam {
  const pages = new Map<string, FrameFacts>();
  const listeners = new Map<string, Set<() => void>>();
  const mirror: FrameMirrorReader = {
    read: () => [],
    peek: (docId, id) => pages.get(`${docId} ${id}`),
  };
  const watcher: FrameMirrorWatcher = {
    watch: (docId, listener) => {
      const set = listeners.get(docId) ?? new Set<() => void>();
      listeners.set(docId, set);
      set.add(listener);
      return () => set.delete(listener);
    },
  };
  return {
    waitFor: ({ frameId = 'frame', ...options } = {}) => livePageWait({ mirror, watcher, docId: 'doc', frameId, ...options }),
    reports: (docId, facts) => {
      pages.set(`${docId} ${facts.id}`, facts);
      for (const listener of [...(listeners.get(docId) ?? [])]) listener();
    },
    watching: () => [...listeners.values()].reduce((count, set) => count + set.size, 0),
  };
}

const page = (id: string, webContentsId?: number): FrameFacts => ({
  id,
  currentUrl: 'http://localhost:3000/',
  health: 'live',
  title: 'shop',
  ...(webContentsId === undefined ? {} : { webContentsId }),
});

describe('waiting for a Frame to report its page (ONL-3503)', () => {
  it('answers a page already mirrored without watching for one', async () => {
    const seam = pretendMirror();
    seam.reports('doc', page('frame', 11));
    const waited: number[] = [];

    expect(await seam.waitFor({ waited: (ms) => waited.push(ms) })()).toMatchObject({ webContentsId: 11 });
    expect(seam.watching()).toBe(0);
    expect(waited).toEqual([]);
  });

  it('answers the page the renderer reports while it waits, and stops watching', async () => {
    const seam = pretendMirror();
    const waited: number[] = [];

    const pending = seam.waitFor({ limitMs: 1_000, waited: (ms) => waited.push(ms) })();
    expect(seam.watching()).toBe(1);
    seam.reports('doc', page('frame', 12));

    expect(await pending).toMatchObject({ webContentsId: 12 });
    expect(seam.watching()).toBe(0);
    expect(waited).toHaveLength(1);
  });

  it('keeps waiting through a push that reports no guest to address', async () => {
    const seam = pretendMirror();

    const pending = seam.waitFor({ limitMs: 1_000 })();
    seam.reports('doc', page('frame'));
    expect(seam.watching()).toBe(1);

    seam.reports('doc', page('frame', 13));
    expect(await pending).toMatchObject({ webContentsId: 13 });
  });

  it('ignores a push about another frame or another document', async () => {
    const seam = pretendMirror();

    const pending = seam.waitFor({ limitMs: 1_000 })();
    seam.reports('doc', page('other', 14));
    seam.reports('another-doc', page('frame', 15));
    expect(seam.watching()).toBe(1);

    seam.reports('doc', page('frame', 16));
    expect(await pending).toMatchObject({ webContentsId: 16 });
  });

  it('gives up with whatever the mirror holds when the wait runs out', async () => {
    const seam = pretendMirror();

    expect(await seam.waitFor({ limitMs: 5 })()).toBeUndefined();
    expect(seam.watching()).toBe(0);

    seam.reports('doc', page('frame'));
    const ranOut = await seam.waitFor({ limitMs: 5 })();
    expect(ranOut?.id).toBe('frame');
    expect(ranOut?.webContentsId).toBeUndefined();
  });

  it('stops when the turn is cancelled, and a later push answers nothing', async () => {
    const seam = pretendMirror();
    const turn = new AbortController();

    const pending = seam.waitFor({ limitMs: 1_000, signal: turn.signal })();
    turn.abort();
    expect(await pending).toBeUndefined();
    expect(seam.watching()).toBe(0);

    seam.reports('doc', page('frame', 17));
    expect(await pending).toBeUndefined();
  });

  it('does not wait for a Frame the renderer has given up on', async () => {
    const gaveUp: FrameFacts[] = [
      { ...page('frame'), crashed: true },
      { ...page('frame'), loadFailed: true },
      { ...page('frame'), health: 'unreachable' },
    ];
    for (const facts of gaveUp) {
      const seam = pretendMirror();
      seam.reports('doc', facts);

      expect((await seam.waitFor()())?.webContentsId).toBeUndefined();
      expect(seam.watching()).toBe(0);
    }
  });

  it('ends a wait in flight the moment a crash is reported', async () => {
    const seam = pretendMirror();

    const pending = seam.waitFor({ limitMs: 1_000 })();
    seam.reports('doc', { ...page('frame'), crashed: true });

    expect((await pending)?.crashed).toBe(true);
    expect(seam.watching()).toBe(0);
  });

  it('ends the wait when the Project has no tab left to mount the Frame', async () => {
    const seam = pretendMirror();
    let open = true;

    const pending = seam.waitFor({ limitMs: 1_000, open: () => open })();
    seam.reports('doc', page('frame'));
    expect(seam.watching()).toBe(1);

    open = false;
    seam.reports('doc', page('frame'));
    expect(await pending).toMatchObject({ id: 'frame' });
    expect(seam.watching()).toBe(0);
  });

  it('settles one of two waits on the same document and leaves the other watching', async () => {
    const seam = pretendMirror();

    const one = seam.waitFor({ frameId: 'frame', limitMs: 1_000 })();
    const two = seam.waitFor({ frameId: 'other', limitMs: 1_000 })();
    expect(seam.watching()).toBe(2);

    seam.reports('doc', page('frame', 18));
    expect(await one).toMatchObject({ webContentsId: 18 });
    expect(seam.watching()).toBe(1);

    seam.reports('doc', page('other', 19));
    expect(await two).toMatchObject({ webContentsId: 19 });
    expect(seam.watching()).toBe(0);
  });

  it('answers at once for a turn cancelled before the wait began', async () => {
    const seam = pretendMirror();
    const turn = new AbortController();
    turn.abort();

    expect(await seam.waitFor({ signal: turn.signal })()).toBeUndefined();
    expect(seam.watching()).toBe(0);
  });
});
