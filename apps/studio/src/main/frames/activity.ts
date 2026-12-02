import type { WebContents } from 'electron';
import type { FrameIdleResult } from '@studio/events';
import { canvasPicture } from '../images/canvas-picture.js';
import { log } from '../log/index.js';
import { everyWebContents } from './guests.js';
import { rendererSharing, sharingSurveys, watchRendererSharing, type GuestList, type SharingSurvey, type SurveySource } from './sharing.js';
import { whenGuestPainted } from './picture.js';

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
}

export function createFrameActivity(guest: ActivityGuest) {
  let idle = false;
  let moving = false;
  let seen = true;
  let paused = false;
  let holds = 0;
  let generation = 0;
  let motionRevision = 0;
  let pausedGeneration = 0;
  let thumbnail: string | undefined;
  let pending = Promise.resolve();

  const wantsPause = (): boolean => idle && holds === 0 && !guest.isLoading();
  // A pause with no picture shows nothing, so a gesture has nothing to hold still for.
  const cameraHolds = (): boolean => moving && holds === 0 && !guest.isLoading() &&
    (!paused || (thumbnail !== undefined && pausedGeneration === generation));
  const snapshot = (): FrameIdleResult => !paused ? { paused: false } : thumbnail === undefined ? { paused } : { paused, thumbnail };
  // A Frame back on screen with no picture wakes, and pauses again under the picture it can now be given (ONL-3396).
  const mustWake = (): boolean => paused
    ? !wantsPause() || pausedGeneration !== generation || (seen && thumbnail === undefined)
    // A renderer still suspended while nothing reports it paused is a release that failed (ONL-3455).
    : guest.isFrozen();
  const reconcile = async (): Promise<void> => {
    if (guest.isDestroyed()) return;
    if (cameraHolds()) return;
    if (mustWake()) {
      await guest.transition(false);
      paused = false;
      thumbnail = undefined;
    }
    if (guest.isDestroyed()) return;
    if (moving || !wantsPause() || paused || guest.isBusy()) return;
    const captureGeneration = generation;
    const captureMotionRevision = motionRevision;
    // Off screen a guest answers no capture, and needs no picture: nobody can see it (ONL-3396).
    const image = seen ? await guest.thumbnail() : undefined;
    if ((seen && image === undefined) || guest.isDestroyed() || moving || !wantsPause() ||
      captureGeneration !== generation || captureMotionRevision !== motionRevision) return;
    await guest.transition(true);
    if (guest.isDestroyed()) return;
    paused = true;
    pausedGeneration = captureGeneration;
    thumbnail = image;
    if (!cameraHolds() && (!wantsPause() || captureGeneration !== generation)) {
      await guest.transition(false);
      paused = false;
      thumbnail = undefined;
    }
  };
  const schedule = (): Promise<void> => {
    const next = pending.then(reconcile);
    pending = next.catch(() => {});
    return next;
  };

  return {
    snapshot,
    /** Records the Frame awake and schedules nothing: the event that ends a freeze must not start the next one.
        Nothing re-pauses the Frame until it is reported idle again (ONL-3455). */
    freezeLost: (): void => {
      paused = false;
      thumbnail = undefined;
    },
    refresh: (): Promise<void> => {
      generation += 1;
      return schedule();
    },
    async setIdle(value: boolean, cameraMoving = false, onScreen = true): Promise<FrameIdleResult> {
      idle = value;
      seen = onScreen;
      if (cameraMoving && !moving) motionRevision += 1;
      moving = cameraMoving;
      await schedule();
      return snapshot();
    },
    async withAwake<T>(run: () => Promise<T>): Promise<T> {
      holds += 1;
      generation += 1;
      try {
        await schedule();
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { reject(new Error('Frame activity timed out')); }, ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export function activityFor(guest: WebContents, allGuests: GuestList = everyWebContents): ReturnType<typeof createFrameActivity> {
  const existing = activities.get(guest);
  if (existing) return existing;
  // One freeze owns this Frame's debugger and its sharing watch at a time; `undefined` means it owns neither,
  // so a watch can never outlive the freeze that armed it (ONL-3455).
  let freeze: { readonly id: number; stopWatching: () => void; suspended: boolean } | undefined;
  let freezes = 0;
  let shared = false;
  // Set by the renderer's end, where a detach would throw on a debugger that still reads attached (ONL-3455).
  let rendererGone = false;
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
  /** False when the renderer kept a freeze nobody could take off it, which stays with its owner rather than
      being reported awake; the renderer's own end releases it (ONL-3455). */
  const release = (): boolean => {
    const owner = freeze;
    if (owner === undefined) return true;
    let refused = false;
    if (!rendererGone && !guest.isDestroyed() && guest.debugger.isAttached()) {
      try {
        // Cleared first: the detach below reaches the listener on this stack, which must find no owner.
        freeze = undefined;
        guest.debugger.detach();
      } catch {
        // A renderer gone reads attached and throws here, but one still suspended is still frozen (ONL-3455).
        refused = owner.suspended && guest.debugger.isAttached();
      }
    }
    if (refused) {
      // The remembered sharing stands with it: a fresh edge every pass would schedule a wake every pass.
      freeze = owner;
      log('frames').warn('frame renderer kept its freeze');
      return false;
    }
    freeze = undefined;
    shared = false;
    owner.stopWatching();
    return true;
  };
  /** The one transition a sharing observation makes: an unchanged reading schedules nothing (ONL-3455). */
  const observeSharing = (survey: SharingSurvey): void => {
    if (freeze === undefined || !activity.snapshot().paused) {
      shared = false;
      return;
    }
    const joined = !isolated(survey);
    if (joined === shared) return;
    shared = joined;
    if (joined) void activity.refresh().catch(() => {});
  };
  const activity = createFrameActivity({
    isDestroyed: () => guest.isDestroyed(),
    isLoading: () => guest.isLoading(),
    // Both of `transition(true)`'s own conditions, so a pause that cannot succeed costs no capture.
    isBusy: () => guest.debugger.isAttached() || !isolated(),
    isFrozen: () => freeze?.suspended === true,
    thumbnail: async () => {
      if (guest.isDestroyed()) return undefined;
      // The pointer's hover state is in the picture, so without this a paused Frame shows a lit button
      // under a pointer that has left it (ONL-3396).
      guest.sendInputEvent({ type: 'mouseLeave', x: 0, y: 0 });
      if (!await whenGuestPainted(guest) || guest.isDestroyed()) return undefined;
      // A guest off screen answers no capture, and a Frame nobody can see pauses without a picture (ONL-3396).
      const image = await within(guest.capturePage(), 1500).catch(() => undefined);
      if (!image || image.isEmpty()) return undefined;
      return canvasPicture(image).image;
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
          owner.suspended = false;
          if (freeze !== undefined && !guest.isDestroyed()) await within(guest.debugger.sendCommand('Animation.setPlaybackRate', { playbackRate: 1 }), 1500);
        } finally {
          released = release();
        }
        if (!released) throw new Error('Frame renderer kept its freeze');
        return;
      }
      if (freeze !== undefined || guest.debugger.isAttached()) throw new Error('Frame debugger is busy');
      if (!isolated()) throw new Error('Frame renderer is shared or capturing');
      guest.debugger.attach('1.3');
      rendererGone = false;
      freezes += 1;
      const id = freezes;
      const owns = (): boolean => freeze?.id === id;
      freeze = { id, stopWatching: () => {}, suspended: false };
      try {
        await within(guest.debugger.sendCommand('Debugger.enable'), 1500);
        if (!owns() || guest.isDestroyed()) throw new Error('Frame debugger detached');
        await within(guest.debugger.sendCommand('Animation.setPlaybackRate', { playbackRate: 0 }), 1500);
        if (!owns() || guest.isDestroyed()) throw new Error('Frame debugger detached');
        if (!isolated()) throw new Error('Frame renderer is shared or capturing');
        let confirm: () => void = () => {};
        let reject: (error: Error) => void = () => {};
        const paused = new Promise<void>((resolve, fail) => { confirm = resolve; reject = fail; });
        const message = (_event: Electron.Event, method: string): void => { if (method === 'Debugger.paused') confirm(); };
        const detached = (): void => { reject(new Error('Frame debugger detached')); };
        guest.debugger.on('message', message);
        guest.debugger.on('detach', detached);
        // From the request on, not from its confirmation: a pause that is never confirmed may have
        // suspended the renderer anyway, and reporting that Frame awake is the one end nothing recovers from.
        freeze.suspended = true;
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
        if (!owns() || guest.isDestroyed() || !isolated()) throw new Error('Frame renderer is shared or unavailable');
        freeze.stopWatching = watchRendererSharing(observeSharing, allGuests);
      } catch (error) {
        if (!guest.isDestroyed() && owns() && guest.debugger.isAttached()) {
          const resumed = await within(guest.debugger.sendCommand('Debugger.disable'), 1500).then(() => true, () => false);
          if (resumed && owns()) freeze.suspended = false;
          if (owns() && !guest.isDestroyed()) await within(guest.debugger.sendCommand('Animation.setPlaybackRate', { playbackRate: 1 }), 1500).catch(() => {});
        }
        release();
        throw error;
      }
    },
  });
  activities.set(guest, activity);
  const monitored = { gone: () => guest.isDestroyed(), guests: allGuests, observeSharing };
  monitoredActivities.add(monitored);
  guest.debugger.on('detach', () => {
    if (freeze === undefined) return;
    release();
    activity.freezeLost();
  });
  guest.on('did-start-loading', () => { void activity.refresh().catch(() => {}); });
  guest.on('did-stop-loading', () => { void activity.refresh().catch(() => {}); });
  // A renderer that is gone took its debugger with it, and no detach reaches the listener above (ONL-3455).
  guest.on('render-process-gone', () => {
    rendererGone = true;
    release();
    activity.freezeLost();
  });
  guest.on('destroyed', () => {
    release();
    monitoredActivities.delete(monitored);
    activity.freezeLost();
  });
  return activity;
}

export function withFrameAwake<T>(guest: WebContents, run: () => Promise<T>): Promise<T> {
  return activities.get(guest)?.withAwake(run) ?? run();
}
