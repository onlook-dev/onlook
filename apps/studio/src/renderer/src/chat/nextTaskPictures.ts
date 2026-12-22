import type { NextTasksCardData } from '@studio/chat-ui';

/** How long past the turn's end a card waits on a clip before it shows that task as text (ONL-2977). */
export const PICTURE_WAIT_MS = 1_000;

export interface ClipToTrack {
  id: string;
  /** The card's turn has ended, so the card is ready to show. */
  ended: boolean;
}

export function clipsToTrack(cards: ReadonlyMap<string, NextTasksCardData>): ClipToTrack[] {
  const clips: ClipToTrack[] = [];
  for (const card of cards.values()) {
    for (const task of card.tasks) {
      if (task.picture !== undefined && 'clip' in task.picture) clips.push({ id: task.picture.clip, ended: card.state.kind !== 'waiting' });
    }
  }
  return clips;
}

export interface Clips {
  /** The clip's object URL, `null` where the card shows text, `undefined` while it is still loading. New with its `Clips`, so a view memoized on it reads the answer of the moment. */
  read: (id: string) => string | null | undefined;
}

export interface PictureLoads {
  track: (toTrack: readonly ClipToTrack[]) => void;
  /** The clips as they read now, a new value each time one settles, so a view memoized on it redraws. A version number the view had to name instead did not survive the React Compiler (ONL-3771). */
  clips: () => Clips;
  subscribe: (listener: () => void) => () => void;
}

interface PictureLoadsDeps {
  resolve: (ref: { id: string }) => Promise<string | null>;
  peek: (ref: { id: string }) => string | null | undefined;
  retain?: (ref: { id: string }) => () => void;
  subscribeClear?: (listener: () => void) => () => void;
  schedule?: (ms: number, run: () => void) => void;
}

/** A clip given up on stays text even if its bytes arrive later, so a shown card never changes height (ONL-2977). */
export function createPictureLoads({ resolve, peek, retain, subscribeClear, schedule = (ms, run) => void setTimeout(run, ms) }: PictureLoadsDeps): PictureLoads {
  type Phase =
    | { phase: 'loading' }
    | { phase: 'waiting' }
    | { phase: 'ready'; url: string | null }
    | { phase: 'cleared' };
  type Load = { state: Phase; release?: () => void };
  const loads = new Map<string, Load>();
  const listeners = new Set<() => void>();
  const reading = (): Clips => ({
    read: (id) => {
      const load = loads.get(id);
      if (load === undefined) return peek({ id });
      return load.state.phase === 'ready' ? load.state.url : undefined;
    },
  });
  let clips = reading();
  const notify = (): void => {
    clips = reading();
    for (const listener of listeners) listener();
  };
  const settle = (id: string, load: Load, url: string | null): void => {
    if (loads.get(id) !== load || (load.state.phase !== 'loading' && load.state.phase !== 'waiting')) return;
    load.state = { phase: 'ready', url };
    if (url === null) {
      load.release?.();
      load.release = undefined;
    }
    notify();
  };
  const clear = (load: Load): void => {
    load.state = { phase: 'cleared' };
    load.release?.();
    load.release = undefined;
  };
  subscribeClear?.(() => {
    for (const load of loads.values()) clear(load);
    loads.clear();
    notify();
  });

  return {
    track(toTrack) {
      const wanted = new Set(toTrack.map(({ id }) => id));
      for (const [id, load] of loads) {
        if (wanted.has(id)) continue;
        loads.delete(id);
        clear(load);
      }
      for (const { id, ended } of toTrack) {
        let load = loads.get(id);
        if (load === undefined) {
          const release = retain?.({ id });
          const known = peek({ id });
          const entry: Load = { state: known === undefined ? { phase: 'loading' } : { phase: 'ready', url: known }, release };
          loads.set(id, entry);
          load = entry;
          if (entry.state.phase === 'loading') void resolve({ id }).then((url) => settle(id, entry, url));
          else if (entry.state.phase === 'ready' && entry.state.url === null) {
            entry.release?.();
            entry.release = undefined;
          }
        }
        if (ended && load.state.phase === 'loading') {
          load.state = { phase: 'waiting' };
          const entry = load;
          schedule(PICTURE_WAIT_MS, () => settle(id, entry, null));
        }
      }
    },
    clips: () => clips,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
