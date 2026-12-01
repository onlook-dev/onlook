import { describe, expect, it } from 'bun:test';

import { FRAME_LOAD_SEED, frameHealthOf, frameLoadAfter, frameLoadFailureOf, frameLoadReseated, type FrameLoad, type FrameLoadEvent, type FrameLoadPhase } from './frameLoad.js';
import type { FrameLoadFailure } from './loadFailure.js';

/** The navigation every seated phase sits on, so an advance is visible as `NAV + 1`. */
const NAV = 4;

const SEATED_FAILURE: FrameLoadFailure = { url: 'http://localhost:3000/first', code: -105, description: 'ERR_NAME_NOT_RESOLVED' };
const NEXT_FAILURE: FrameLoadFailure = { url: 'http://localhost:3000/second', code: -102, description: 'ERR_CONNECTION_REFUSED' };

const PHASES = {
  starting: { phase: 'starting', navigation: NAV },
  loading: { phase: 'loading', navigation: NAV },
  ready: { phase: 'ready', navigation: NAV },
  failed: { phase: 'failed', navigation: NAV, failure: SEATED_FAILURE },
  gone: { phase: 'gone', navigation: NAV },
} satisfies Record<FrameLoadPhase, FrameLoad>;

type Name = keyof typeof PHASES;
const COLUMNS = ['starting', 'loading', 'ready', 'failed', 'gone'] as const satisfies readonly Name[];

/** What a cell says: the phase the event moves to, or that the value passed in comes back. */
type Outcome = Name | 'unchanged';

const RESTART: FrameLoadEvent = { kind: 'restart' };
const RELEASE: FrameLoadEvent = { kind: 'release' };
const ATTACHMENT_REFUSED: FrameLoadEvent = { kind: 'attachment-refused' };
const MAIN_NAVIGATION: FrameLoadEvent = { kind: 'did-start-navigation', isMainFrame: true, isInPlace: false };
const IN_PLACE_NAVIGATION: FrameLoadEvent = { kind: 'did-start-navigation', isMainFrame: true, isInPlace: true };
const SUBFRAME_NAVIGATION: FrameLoadEvent = { kind: 'did-start-navigation', isMainFrame: false, isInPlace: false };
const COMMITTED: FrameLoadEvent = { kind: 'did-navigate' };
const ABORTED_FAILURE: FrameLoadEvent = { kind: 'did-fail-load', errorCode: -3, isMainFrame: true, validatedURL: 'http://localhost:3000/download', errorDescription: 'ERR_ABORTED' };
const SUBFRAME_FAILURE: FrameLoadEvent = { kind: 'did-fail-load', errorCode: -105, isMainFrame: false, validatedURL: 'http://localhost:3000/widget', errorDescription: 'ERR_NAME_NOT_RESOLVED' };
const MAIN_FAILURE: FrameLoadEvent = { kind: 'did-fail-load', errorCode: NEXT_FAILURE.code, isMainFrame: true, validatedURL: NEXT_FAILURE.url, errorDescription: NEXT_FAILURE.description };
const CRASHED_STOP: FrameLoadEvent = { kind: 'did-stop-loading', crashed: true, onMountUrl: false, mainFrameLoading: false };
const MOUNT_STOP: FrameLoadEvent = { kind: 'did-stop-loading', crashed: false, onMountUrl: true, mainFrameLoading: false };
const LOADING_STOP: FrameLoadEvent = { kind: 'did-stop-loading', crashed: false, onMountUrl: false, mainFrameLoading: true };
const SETTLED_STOP: FrameLoadEvent = { kind: 'did-stop-loading', crashed: false, onMountUrl: false, mainFrameLoading: false };
const RENDERER_GONE: FrameLoadEvent = { kind: 'render-process-gone' };

/** One row per event case, one cell per phase in `COLUMNS` order, with what the row does to the navigation. */
const TABLE: readonly (readonly [string, FrameLoadEvent, 0 | 1, readonly Outcome[]])[] = [
  ['restart', RESTART, 1, ['starting', 'starting', 'starting', 'starting', 'starting']],
  ['release', RELEASE, 1, ['starting', 'starting', 'starting', 'unchanged', 'unchanged']],
  ['attachment refused', ATTACHMENT_REFUSED, 0, ['failed', 'failed', 'failed', 'unchanged', 'unchanged']],
  ['main navigation', MAIN_NAVIGATION, 1, ['loading', 'loading', 'loading', 'loading', 'loading']],
  ['navigation in place', IN_PLACE_NAVIGATION, 0, ['unchanged', 'unchanged', 'unchanged', 'unchanged', 'unchanged']],
  ['subframe navigation', SUBFRAME_NAVIGATION, 0, ['unchanged', 'unchanged', 'unchanged', 'unchanged', 'unchanged']],
  ['did-navigate', COMMITTED, 0, ['unchanged', 'unchanged', 'unchanged', 'unchanged', 'unchanged']],
  ['aborted main failure', ABORTED_FAILURE, 0, ['unchanged', 'unchanged', 'unchanged', 'unchanged', 'unchanged']],
  ['subframe failure', SUBFRAME_FAILURE, 0, ['unchanged', 'unchanged', 'unchanged', 'unchanged', 'unchanged']],
  ['main failure', MAIN_FAILURE, 0, ['failed', 'failed', 'failed', 'failed', 'unchanged']],
  ['crashed stop', CRASHED_STOP, 0, ['gone', 'gone', 'gone', 'unchanged', 'unchanged']],
  ['mount-address stop', MOUNT_STOP, 0, ['unchanged', 'unchanged', 'unchanged', 'unchanged', 'unchanged']],
  ['still-loading stop', LOADING_STOP, 0, ['unchanged', 'unchanged', 'unchanged', 'unchanged', 'unchanged']],
  ['settled stop', SETTLED_STOP, 0, ['ready', 'ready', 'unchanged', 'unchanged', 'unchanged']],
  ['render-process-gone', RENDERER_GONE, 0, ['gone', 'gone', 'gone', 'unchanged', 'unchanged']],
];

const EVENTS: readonly (readonly [string, FrameLoadEvent])[] = TABLE.map(([name, event]) => [name, event] as const);

const ADVANCING: readonly string[] = ['restart', 'release', 'main navigation'];

const after = (load: FrameLoad, ...events: readonly FrameLoadEvent[]): FrameLoad => events.reduce(frameLoadAfter, load);

it('releases live loads without retrying crashed or failed pages', () => {
  for (const load of Object.values(PHASES)) {
    const next = frameLoadAfter(load, { kind: 'release' });
    if (load.phase === 'gone' || load.phase === 'failed') expect(next).toBe(load);
    else expect(next).toEqual({ phase: 'starting', navigation: NAV + 1 });
  }
});

describe('the Frame load table', () => {
  it('names every event case against every phase', () => {
    expect(new Set(TABLE.map(([, event]) => event.kind))).toEqual(new Set([
      'restart', 'release', 'attachment-refused', 'did-start-navigation', 'did-navigate', 'did-fail-load', 'did-stop-loading', 'render-process-gone',
    ]));
    expect(TABLE.length).toBe(15);
    expect(TABLE.map(([, , , row]) => row.length)).toEqual(TABLE.map(() => COLUMNS.length));
  });

  for (const [name, event, advance, row] of TABLE) {
    for (const [index, outcome] of row.entries()) {
      const from = COLUMNS[index]!;
      it(`${name}, ${from}: ${outcome}`, () => {
        const load: FrameLoad = PHASES[from];
        const next = frameLoadAfter(load, event);
        if (outcome === 'unchanged') {
          expect(next).toBe(load);
          return;
        }
        expect(next.phase).toBe(outcome);
        expect(next.navigation).toBe(NAV + advance);
      });
    }
  }
});

describe('the Frame load navigation', () => {
  it('advances by one on a restart and a main navigation, and on nothing else', () => {
    for (const [name, event] of EVENTS) {
      for (const from of COLUMNS) {
        const load: FrameLoad = PHASES[from];
        expect(frameLoadAfter(load, event).navigation - load.navigation).toBe(ADVANCING.includes(name) && !(name === 'release' && (from === 'failed' || from === 'gone')) ? 1 : 0);
      }
    }
  });

  it('never decreases across a step', () => {
    for (const [, event] of EVENTS) {
      for (const from of COLUMNS) {
        const load: FrameLoad = PHASES[from];
        expect(frameLoadAfter(load, event).navigation).toBeGreaterThanOrEqual(load.navigation);
      }
    }
  });

  it('seeds a Frame at starting before its first load', () => {
    expect(FRAME_LOAD_SEED).toEqual({ phase: 'starting', navigation: 0 });
  });

  it('advances twice over two main navigations with no stop between them', () => {
    const next = after(PHASES.ready, MAIN_NAVIGATION, MAIN_NAVIGATION);
    expect(next).toEqual({ phase: 'loading', navigation: NAV + 2 });
  });
});

describe('the Frame load failure', () => {
  it('sits on no phase but failed', () => {
    for (const [, event] of EVENTS) {
      for (const from of COLUMNS) {
        const next = frameLoadAfter(PHASES[from], event);
        if (next.phase !== 'failed') expect('failure' in next).toBe(false);
      }
    }
  });

  it('is absent when an attachment refusal fails the Frame', () => {
    for (const from of ['starting', 'loading', 'ready'] as const) {
      const next = frameLoadAfter(PHASES[from], ATTACHMENT_REFUSED);
      expect(next.phase).toBe('failed');
      expect('failure' in next).toBe(false);
    }
  });

  it('outlives every ending but a new load, so the page that failed is still named', () => {
    for (const ending of [ATTACHMENT_REFUSED, CRASHED_STOP, RENDERER_GONE, SETTLED_STOP, MOUNT_STOP, LOADING_STOP]) {
      expect(frameLoadAfter(PHASES.failed, ending)).toBe(PHASES.failed);
    }
    expect(frameLoadFailureOf(frameLoadAfter(PHASES.failed, MAIN_NAVIGATION))).toBeUndefined();
    expect(frameLoadFailureOf(frameLoadAfter(PHASES.failed, RESTART))).toBeUndefined();
  });

  it('is built from the failing event, and a second failure replaces it', () => {
    const next = frameLoadAfter(PHASES.failed, MAIN_FAILURE);
    expect(next).toEqual({ phase: 'failed', navigation: NAV, failure: NEXT_FAILURE });
  });
});

describe('the failure a Frame load carries', () => {
  it('is the failed phase\'s own, and nothing on the other four', () => {
    expect(frameLoadFailureOf(PHASES.failed)).toBe(SEATED_FAILURE);
    for (const from of ['starting', 'loading', 'ready', 'gone'] as const) {
      expect(frameLoadFailureOf(PHASES[from])).toBeUndefined();
    }
  });

  it('is absent on a failed load that never had one', () => {
    expect(frameLoadFailureOf(frameLoadAfter(PHASES.loading, ATTACHMENT_REFUSED))).toBeUndefined();
  });
});

describe('a re-seated Frame load', () => {
  it('advances the navigation from every phase and carries no failure', () => {
    for (const from of COLUMNS) {
      const next = frameLoadReseated(PHASES[from]);
      expect(next.phase).toBe(from);
      expect(next.navigation).toBe(NAV + 1);
      expect('failure' in next).toBe(false);
    }
  });
});

describe('a refusal that repeats', () => {
  it('returns the value it was given, so a Frame already failed by one is not written again', () => {
    const refused = frameLoadAfter(PHASES.loading, ATTACHMENT_REFUSED);
    expect(refused).toEqual({ phase: 'failed', navigation: NAV });
    expect(frameLoadAfter(refused, ATTACHMENT_REFUSED)).toBe(refused);
  });

  it('leaves a Frame that already failed with a named page alone', () => {
    expect(frameLoadAfter(PHASES.failed, ATTACHMENT_REFUSED)).toBe(PHASES.failed);
  });
});

describe('the Frame health a phase reads as', () => {
  it('answers loading, loading, live, unreachable, unreachable', () => {
    expect(COLUMNS.map((name) => frameHealthOf(PHASES[name]))).toEqual(['loading', 'loading', 'live', 'unreachable', 'unreachable']);
  });
});

describe('every Frame load phase has a way out', () => {
  /** The first event of a shortest path from `from` to `target`, over the whole table. */
  function firstEventTowards(from: Name, target: Name): string {
    const queue: (readonly [Name, string])[] = [[from, 'nothing']];
    const seen = new Set<Name>([from]);
    while (queue.length > 0) {
      const [phase, first] = queue.shift()!;
      if (phase === target) return first;
      for (const [name, event] of EVENTS) {
        const next = frameLoadAfter(PHASES[phase], event).phase;
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push([next, first === 'nothing' ? name : first]);
      }
    }
    return `${target} is unreachable`;
  }

  const RESTARTS: readonly string[] = ['restart', 'main navigation'];
  const TOWARDS_READY = {
    starting: ['settled stop'],
    loading: ['settled stop'],
    ready: ['nothing'],
    failed: RESTARTS,
    gone: RESTARTS,
  } satisfies Record<Name, readonly string[]>;
  const CRASHES: readonly string[] = ['crashed stop', 'render-process-gone'];
  const TOWARDS_GONE = {
    starting: CRASHES,
    loading: CRASHES,
    ready: CRASHES,
    // A crash leaves a failed Frame alone, so the page it named survives; only a new load reopens it.
    failed: RESTARTS,
    gone: ['nothing'],
  } satisfies Record<Name, readonly string[]>;

  for (const from of COLUMNS) {
    it(`reaches ready from ${from} through ${TOWARDS_READY[from].join(' or ')}`, () => {
      expect(TOWARDS_READY[from]).toContain(firstEventTowards(from, 'ready'));
    });

    it(`reaches gone from ${from} through ${TOWARDS_GONE[from].join(' or ')}`, () => {
      expect(TOWARDS_GONE[from]).toContain(firstEventTowards(from, 'gone'));
    });
  }
});

describe('a Frame load over a sequence of events', () => {
  it('stays loading through a stop its newer navigation superseded', () => {
    const loading = after(FRAME_LOAD_SEED, MAIN_NAVIGATION, LOADING_STOP);
    expect(loading).toEqual({ phase: 'loading', navigation: 1 });
    expect(frameLoadAfter(loading, SETTLED_STOP)).toEqual({ phase: 'ready', navigation: 1 });
  });

  it('stays gone once its renderer crashed', () => {
    const gone = frameLoadAfter(PHASES.ready, CRASHED_STOP);
    expect(gone).toEqual({ phase: 'gone', navigation: NAV });
    expect(frameLoadAfter(gone, RENDERER_GONE)).toBe(gone);
  });

  it('leaves gone only for a main navigation or a restart', () => {
    const gone: FrameLoad = PHASES.gone;
    for (const event of [SETTLED_STOP, MOUNT_STOP, COMMITTED, SUBFRAME_FAILURE, MAIN_FAILURE]) {
      expect(frameLoadAfter(gone, event)).toBe(gone);
    }
    expect(frameLoadAfter(gone, MAIN_NAVIGATION)).toEqual({ phase: 'loading', navigation: NAV + 1 });
    expect(frameLoadAfter(gone, RESTART)).toEqual({ phase: 'starting', navigation: NAV + 1 });
  });

  it('keeps a main failure through its own stop, and the next navigation clears it', () => {
    const failed = frameLoadAfter(PHASES.loading, MAIN_FAILURE);
    expect(failed).toEqual({ phase: 'failed', navigation: NAV, failure: NEXT_FAILURE });
    expect(frameLoadAfter(failed, SETTLED_STOP)).toBe(failed);
    expect(after(failed, MAIN_NAVIGATION, SETTLED_STOP)).toEqual({ phase: 'ready', navigation: NAV + 1 });
  });

  it('reads ready after a stop that follows an aborted main load', () => {
    for (const from of ['starting', 'loading'] as const) {
      const load: FrameLoad = PHASES[from];
      expect(frameLoadAfter(load, ABORTED_FAILURE)).toBe(load);
      expect(after(load, ABORTED_FAILURE, SETTLED_STOP)).toEqual({ phase: 'ready', navigation: NAV });
    }
  });

  it('reads nothing into a stop on the mount address', () => {
    for (const from of COLUMNS) {
      const load: FrameLoad = PHASES[from];
      expect(frameLoadAfter(load, MOUNT_STOP)).toBe(load);
    }
  });
});
