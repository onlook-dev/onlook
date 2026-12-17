import electron, { type WebContents } from 'electron';
import { withDeadline } from '../../lib/with-deadline.js';
import { IPC_EMIT, parseHttpUrl, type FrameIdleChanged, type FrameIdleResult } from '@studio/events';
import { log } from '../log/index.js';
import { everyWebContents } from './guests.js';
import { invalidateRendererSharing, rendererSharing, sharingSurveys, watchRendererSharing, type GuestList, type SharingSurvey, type SurveySource } from './sharing.js';
import { rememberFramePicture } from './picture.js';

export interface ActivityGuest {
  isDestroyed(): boolean;
  isLoading(): boolean;
  /** True while something else owns the guest's renderer, which a pause must not interrupt. */
  isBusy(): boolean;
  /** True while the renderer may still be suspended, so a release that failed is retried (ONL-3455). */
  isFrozen(): boolean;
  /** Undefined when the guest cannot be pictured now, which keeps a Frame the user can see awake (ONL-3396). */
  thumbnail(): Promise<string | undefined>;
  transition(paused: boolean): Promise<void>;
  /** Lets a woken page run what reached it while paused, and waits out a load that starts (ONL-3681). */
  settle(reloadSent: boolean): Promise<void>;
}

const PAGE_DRAIN_MS = 500;
const RELOAD_START_MS = 1_000;
const RELOAD_LOAD_MS = 5_000;

export function createFrameActivity(guest: ActivityGuest, changed: (state: FrameIdleResult, requestId: number) => void = () => {}) {
  let idle = false;
  let moving = false;
  let seen = true;
  let phase: 'awake' | 'capturing' | 'pausing' | 'paused' | 'waking' | 'disposed' = 'awake';
  let holds = 0;
  let generation = 0;
  let motionRevision = 0;
  let pausedGeneration = 0;
  let thumbnail: string | undefined;
  let pictureRevision = 0;
  let freezeRevision = 0;
  let pending = Promise.resolve();
  let requestId = 0;
  let published: FrameIdleResult = { paused: false };
  let wakes = 0;
  let settles = 0;
  let stale = false;
  let settling = Promise.resolve();

  const isPaused = (): boolean => phase === 'paused' || phase === 'waking';
  const wantsPause = (): boolean => idle && holds === 0 && !guest.isLoading();
  // A pause with no picture shows nothing, so a gesture has nothing to hold still for.
  const cameraHolds = (): boolean => moving && holds === 0 && !guest.isLoading() &&
    (!isPaused() || (thumbnail !== undefined && pausedGeneration === generation));
  const snapshot = (knownPictureRevision?: number): FrameIdleResult => {
    if (!isPaused()) return { paused: false };
    if (knownPictureRevision === undefined) return thumbnail === undefined ? { paused: true } : { paused: true, thumbnail };
    return thumbnail === undefined || knownPictureRevision === pictureRevision
      ? { paused: true, pictureRevision }
      : { paused: true, pictureRevision, thumbnail };
  };
  const publish = (): void => {
    const state = snapshot(0);
    if (state.paused === published.paused && state.pictureRevision === published.pictureRevision) return;
    published = state;
    changed(state, requestId);
  };
  const wake = async (): Promise<void> => {
    const revision = freezeRevision;
    const previous = phase;
    phase = 'waking';
    try {
      await guest.transition(false);
      if (revision !== freezeRevision) return;
      phase = guest.isDestroyed() ? 'disposed' : 'awake';
      thumbnail = undefined;
      wakes += 1;
      if (stale) {
        stale = false;
        startSettle();
      }
    } catch (error) {
      if (revision === freezeRevision) phase = guest.isDestroyed() ? 'disposed' : previous;
      throw error;
    }
  };
  const mustWake = (): boolean => isPaused()
    ? !wantsPause() || pausedGeneration !== generation || (seen && (thumbnail === undefined || stale))
    : guest.isFrozen();
  const reconcile = async (): Promise<void> => {
    const revision = freezeRevision;
    if (guest.isDestroyed()) { phase = 'disposed'; return; }
    if (cameraHolds()) return;
    if (mustWake()) {
      await wake();
    }
    if (revision !== freezeRevision || guest.isDestroyed()) return;
    if (moving || !wantsPause() || isPaused() || guest.isBusy()) return;
    const captureGeneration = generation;
    const captureMotionRevision = motionRevision;
    // Off screen a guest answers no capture, and needs no picture: nobody can see it (ONL-3396).
    phase = 'capturing';
    let image: string | undefined;
    try {
      image = seen ? await guest.thumbnail() : undefined;
    } finally {
      if (revision === freezeRevision) phase = guest.isDestroyed() ? 'disposed' : 'awake';
    }
    if (revision !== freezeRevision || (seen && image === undefined) || guest.isDestroyed() || moving || !wantsPause() ||
      captureGeneration !== generation || captureMotionRevision !== motionRevision) return;
    phase = 'pausing';
    try {
      await guest.transition(true);
    } catch (error) {
      if (revision === freezeRevision) phase = guest.isDestroyed() ? 'disposed' : 'awake';
      throw error;
    }
    if (revision !== freezeRevision) return;
    if (guest.isDestroyed()) { phase = 'disposed'; return; }
    phase = 'paused';
    pausedGeneration = captureGeneration;
    thumbnail = image;
    pictureRevision += 1;
    if (!cameraHolds() && (!wantsPause() || captureGeneration !== generation)) {
      await wake();
    }
  };
  const startSettle = (): void => {
    holds += 1;
    settles += 1;
    const done = guest.settle(true).catch(() => {}).then(() => {
      holds -= 1;
      return schedule().catch(() => {});
    });
    settling = Promise.all([settling, done]).then(() => {});
  };
  const schedule = (): Promise<void> => {
    const next = pending.then(async () => {
      try {
        await reconcile();
      } finally {
        publish();
      }
    });
    pending = next.catch(() => {});
    return next;
  };

  return {
    snapshot,
    freezeLost: (): void => {
      freezeRevision += 1;
      phase = guest.isDestroyed() ? 'disposed' : 'awake';
      thumbnail = undefined;
      publish();
    },
    refresh: (): Promise<void> => {
      generation += 1;
      return schedule();
    },
    async changed(): Promise<void> {
      if (phase === 'disposed' || (phase === 'awake' && !wantsPause())) return;
      stale = true;
      await schedule();
      await settling;
    },
    async setIdle(value: boolean, cameraMoving = false, onScreen = true, knownPictureRevision?: number, owner = 0): Promise<FrameIdleResult> {
      requestId = owner;
      idle = value;
      seen = onScreen;
      if (cameraMoving && !moving) motionRevision += 1;
      moving = cameraMoving;
      await schedule();
      return snapshot(knownPictureRevision);
    },
    async withAwake<T>(run: () => Promise<T>): Promise<T> {
      holds += 1;
      generation += 1;
      try {
        const wakesBefore = wakes;
        const settlesBefore = settles;
        await schedule();
        await settling;
        if (wakes !== wakesBefore && settles === settlesBefore) await guest.settle(false);
        return await run();
      } finally {
        holds -= 1;
        void schedule().catch(() => {});
      }
    },
  };
}

const activities = new WeakMap<WebContents, ReturnType<typeof createFrameActivity>>();
const monitoredActivities = new Set<{
  gone: () => boolean;
  guests: GuestList;
  observeSharing: (survey: SharingSurvey) => void;
}>();

/** Nothing yields inside this sweep, so Frames drawn from one guest list share one reading of it (ONL-3455). */
export function checkFrameProcessSharing(surveyOf: SurveySource = sharingSurveys()): void {
  invalidateRendererSharing();
  for (const entry of [...monitoredActivities]) {
    if (entry.gone()) {
      monitoredActivities.delete(entry);
      continue;
    }
    try {
      entry.observeSharing(surveyOf(entry.guests));
    } catch {
      // This sweep runs in a frame listener, so one Frame nobody can judge must cost neither the Frames
      // after it nor the Tab shells swept next (ONL-3455).
    }
  }
}

async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  return withDeadline(work, ms, () => { throw new Error('Frame activity timed out'); });
}

export function activityFor(guest: WebContents, allGuests: GuestList = everyWebContents): ReturnType<typeof createFrameActivity> {
  const existing = activities.get(guest);
  if (existing) return existing;
  interface FreezeOwner {
    readonly id: number;
    phase: 'attaching' | 'suspended-isolated' | 'suspended-shared' | 'resumed' | 'gone' | 'released';
  }
  let freeze: FreezeOwner | undefined;
  let freezes = 0;
  const suspended = (owner: FreezeOwner | undefined): boolean => owner?.phase === 'suspended-isolated' || owner?.phase === 'suspended-shared';
  const isCapturing = (): boolean => {
    const host = guest.hostWebContents;
    return guest.isBeingCaptured() && !(host && !host.isDestroyed() && host.isBeingCaptured());
  };
  const sharing = rendererSharing(guest, allGuests);
  const isolated = (survey?: SharingSurvey): boolean => {
    try {
      if (guest.isDestroyed() || isCapturing()) return false;
    } catch {
      return false;
    }
    return sharing.isolated(survey);
  };
  let sharingPhase: 'unobserved' | 'isolated' | 'shared' | 'disposed' = 'unobserved';
  const available = (): boolean => {
    const alone = isolated();
    if (sharingPhase !== 'disposed') sharingPhase = alone ? 'isolated' : 'shared';
    return alone;
  };
  const release = (owner = freeze): boolean => {
    if (owner === undefined || freeze?.id !== owner.id) return true;
    let refused = false;
    if (owner.phase !== 'gone' && !guest.isDestroyed() && guest.debugger.isAttached()) {
      try {
        // Cleared first: the detach below reaches the listener on this stack, which must find no owner.
        freeze = undefined;
        guest.debugger.detach();
      } catch {
        // A renderer gone reads attached and throws here, but one still suspended is still frozen (ONL-3455).
        refused = suspended(owner) && guest.debugger.isAttached();
      }
    }
    if (refused) {
      // The remembered sharing stands with it: a fresh edge every pass would schedule a wake every pass.
      freeze = owner;
      log('frames').warn('frame renderer kept its freeze');
      return false;
    }
    freeze = undefined;
    owner.phase = 'released';
    return true;
  };
  /** The one transition a sharing observation makes: an unchanged reading schedules nothing (ONL-3455). */
  const observeSharing = (survey: SharingSurvey): void => {
    if (sharingPhase === 'disposed') return;
    const next = isolated(survey) ? 'isolated' : 'shared';
    if (next === sharingPhase) return;
    const previous = sharingPhase;
    sharingPhase = next;
    if (freeze !== undefined && suspended(freeze)) freeze.phase = next === 'shared' ? 'suspended-shared' : 'suspended-isolated';
    if (previous !== 'unobserved' && (next === 'isolated' || activity.snapshot().paused)) void activity.refresh().catch(() => {});
  };
  const activity = createFrameActivity({
    isDestroyed: () => guest.isDestroyed(),
    isLoading: () => guest.isLoading(),
    // Both of `transition(true)`'s own conditions, so a pause that cannot succeed costs no capture.
    isBusy: () => {
      const alone = available();
      return guest.debugger.isAttached() || !alone;
    },
    isFrozen: () => suspended(freeze),
    settle: (reloadSent) => settlePage(guest, reloadSent),
    thumbnail: async () => {
      if (guest.isDestroyed()) return undefined;
      guest.sendInputEvent({ type: 'mouseLeave', x: 0, y: 0 });
      return rememberFramePicture(guest);
    },
    transition: async (frozen) => {
      if (!frozen) {
        if (freeze === undefined) return;
        if (guest.isDestroyed() || !guest.debugger.isAttached()) {
          release();
          return;
        }
        const owner = freeze;
        let released = false;
        try {
          await within(guest.debugger.sendCommand('Debugger.disable'), 1500);
          if (freeze?.id !== owner.id) return;
          owner.phase = 'resumed';
          if (!guest.isDestroyed()) await within(guest.debugger.sendCommand('Animation.setPlaybackRate', { playbackRate: 1 }), 1500);
        } finally {
          released = release(owner);
        }
        if (!released) throw new Error('Frame renderer kept its freeze');
        return;
      }
      if (freeze !== undefined || guest.debugger.isAttached()) throw new Error('Frame debugger is busy');
      if (!available()) throw new Error('Frame renderer is shared or capturing');
      guest.debugger.attach('1.3');
      freezes += 1;
      const id = freezes;
      const owns = (): boolean => freeze?.id === id;
      const owner: FreezeOwner = { id, phase: 'attaching' };
      freeze = owner;
      try {
        await within(guest.debugger.sendCommand('Debugger.enable'), 1500);
        if (!owns() || guest.isDestroyed()) throw new Error('Frame debugger detached');
        await within(guest.debugger.sendCommand('Animation.setPlaybackRate', { playbackRate: 0 }), 1500);
        if (!owns() || guest.isDestroyed()) throw new Error('Frame debugger detached');
        if (!available()) throw new Error('Frame renderer is shared or capturing');
        let confirm: () => void = () => {};
        let reject: (error: Error) => void = () => {};
        const paused = new Promise<void>((resolve, fail) => { confirm = resolve; reject = fail; });
        const message = (_event: Electron.Event, method: string): void => { if (method === 'Debugger.paused') confirm(); };
        const detached = (): void => { reject(new Error('Frame debugger detached')); };
        guest.debugger.on('message', message);
        guest.debugger.on('detach', detached);
        owner.phase = 'suspended-isolated';
        try {
          await within(Promise.all([
            guest.debugger.sendCommand('Debugger.pause').then(() => {
              if (owns() && !guest.isDestroyed()) void guest.debugger.sendCommand('Runtime.evaluate', { expression: 'void 0' }).catch(() => {});
            }),
            paused,
          ]), 1500);
        } finally {
          guest.debugger.removeListener('message', message);
          guest.debugger.removeListener('detach', detached);
        }
        if (!owns() || guest.isDestroyed() || !available()) throw new Error('Frame renderer is shared or unavailable');
      } catch (error) {
        if (!guest.isDestroyed() && owns() && guest.debugger.isAttached()) {
          const resumed = await within(guest.debugger.sendCommand('Debugger.disable'), 1500).then(() => true, () => false);
          if (resumed && owns()) owner.phase = 'resumed';
          if (owns() && !guest.isDestroyed()) await within(guest.debugger.sendCommand('Animation.setPlaybackRate', { playbackRate: 1 }), 1500).catch(() => {});
        }
        release(owner);
        throw error;
      }
    },
  }, (state, requestId) => {
    if (guest.isDestroyed()) return;
    const host = guest.hostWebContents;
    if (!host || host.isDestroyed()) return;
    host.send(IPC_EMIT.frameIdleChanged, { ...state, webContentsId: guest.id, requestId } satisfies FrameIdleChanged);
  });
  activities.set(guest, activity);
  const stopWatching = watchRendererSharing(observeSharing, allGuests);
  const monitored = { gone: () => guest.isDestroyed(), guests: allGuests, observeSharing };
  monitoredActivities.add(monitored);
  guest.debugger.on('detach', () => {
    if (freeze === undefined) return;
    freeze.phase = 'gone';
    release();
    activity.freezeLost();
  });
  guest.on('did-start-loading', () => { void activity.refresh().catch(() => {}); });
  guest.on('did-stop-loading', () => { void activity.refresh().catch(() => {}); });
  // A renderer that is gone took its debugger with it, and no detach reaches the listener above (ONL-3455).
  guest.on('render-process-gone', () => {
    if (freeze !== undefined) freeze.phase = 'gone';
    release();
    activity.freezeLost();
  });
  guest.on('destroyed', () => {
    sharingPhase = 'disposed';
    stopWatching();
    release();
    monitoredActivities.delete(monitored);
    activity.freezeLost();
  });
  return activity;
}

async function settlePage(guest: WebContents, reloadSent: boolean): Promise<void> {
  if (guest.isDestroyed()) return;
  let started = guest.isLoading();
  let begun: () => void = () => {};
  let stopped: () => void = () => {};
  const navigating = new Promise<void>((resolve) => { begun = resolve; });
  const loaded = new Promise<void>((resolve) => { stopped = resolve; });
  const onStart = (): void => { started = true; begun(); };
  guest.on('did-start-loading', onStart);
  guest.on('did-stop-loading', stopped);
  try {
    const drained = guest.executeJavaScriptInIsolatedWorld(999, [{ code: 'new Promise((resolve) => setTimeout(resolve, 0))' }]);
    await withDeadline(drained.then(() => {}, () => {}), PAGE_DRAIN_MS, () => {});
    if (reloadSent && !started) await withDeadline(navigating, RELOAD_START_MS, () => {});
    if (started && !guest.isDestroyed() && guest.isLoading()) await withDeadline(loaded, RELOAD_LOAD_MS, () => {});
  } finally {
    guest.removeListener('did-start-loading', onStart);
    guest.removeListener('did-stop-loading', stopped);
  }
}

export function wakeFramesServedOn(port: number, allGuests: () => readonly WebContents[] = () => electron.webContents.getAllWebContents()): Promise<void> {
  const woken: Promise<void>[] = [];
  for (const guest of allGuests()) {
    if (guest.isDestroyed() || guest.getType() !== 'webview') continue;
    const url = parseHttpUrl(guest.getURL());
    if (url === undefined || url.port !== String(port) || (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1')) continue;
    const activity = activities.get(guest);
    if (activity !== undefined) woken.push(activity.changed().catch(() => {}));
  }
  return Promise.all(woken).then(() => {});
}

export function withFrameAwake<T>(guest: WebContents, run: () => Promise<T>): Promise<T> {
  return activities.get(guest)?.withAwake(run) ?? run();
}
