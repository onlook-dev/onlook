import type { WebContents } from 'electron';
import type { FrameIdleResult } from '@studio/events';
import { canvasPicture } from '../images/canvas-picture.js';
import { allFrameContents, RendererSharingSnapshot, watchRendererSharing } from './sharing.js';
import { whenGuestPainted } from './picture.js';

export interface ActivityGuest {
  isDestroyed(): boolean;
  isLoading(): boolean;
  /** True while something else owns the guest's renderer, which a pause must not interrupt. */
  isBusy(): boolean;
  /** Undefined when the guest cannot be pictured now, which keeps a Frame the user can see awake (ONL-3396). */
  thumbnail(): Promise<string | undefined>;
  transition(paused: boolean): Promise<void>;
}

export function createFrameActivity(guest: ActivityGuest) {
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
  let pending = Promise.resolve();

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
  const wake = async (): Promise<void> => {
    phase = 'waking';
    try {
      await guest.transition(false);
      phase = guest.isDestroyed() ? 'disposed' : 'awake';
      thumbnail = undefined;
    } catch (error) {
      phase = guest.isDestroyed() ? 'disposed' : 'paused';
      throw error;
    }
  };
  const reconcile = async (): Promise<void> => {
    if (guest.isDestroyed()) { phase = 'disposed'; return; }
    if (cameraHolds()) return;
    // A Frame back on screen with no picture wakes, and pauses again under the picture it can now be given (ONL-3396).
    if (isPaused() && (!wantsPause() || pausedGeneration !== generation || (seen && thumbnail === undefined))) {
      await wake();
    }
    if (guest.isDestroyed()) return;
    if (moving || !wantsPause() || isPaused() || guest.isBusy()) return;
    const captureGeneration = generation;
    const captureMotionRevision = motionRevision;
    // Off screen a guest answers no capture, and needs no picture: nobody can see it (ONL-3396).
    phase = 'capturing';
    let image: string | undefined;
    try {
      image = seen ? await guest.thumbnail() : undefined;
    } finally {
      phase = guest.isDestroyed() ? 'disposed' : 'awake';
    }
    if ((seen && image === undefined) || guest.isDestroyed() || moving || !wantsPause() ||
      captureGeneration !== generation || captureMotionRevision !== motionRevision) return;
    phase = 'pausing';
    try {
      await guest.transition(true);
    } catch (error) {
      phase = guest.isDestroyed() ? 'disposed' : 'awake';
      throw error;
    }
    if (guest.isDestroyed()) { phase = 'disposed'; return; }
    phase = 'paused';
    pausedGeneration = captureGeneration;
    thumbnail = image;
    pictureRevision += 1;
    if (!cameraHolds() && (!wantsPause() || captureGeneration !== generation)) {
      await wake();
    }
  };
  const schedule = (): Promise<void> => {
    const next = pending.then(reconcile);
    pending = next.catch(() => {});
    return next;
  };

  return {
    snapshot,
    refresh: (): Promise<void> => {
      generation += 1;
      return schedule();
    },
    async setIdle(value: boolean, cameraMoving = false, onScreen = true, knownPictureRevision?: number): Promise<FrameIdleResult> {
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

export function activityFor(guest: WebContents, allGuests: () => WebContents[] = allFrameContents): ReturnType<typeof createFrameActivity> {
  const existing = activities.get(guest);
  if (existing) return existing;
  let debuggerRun: { phase: 'attached' | 'waking' | 'released' } = { phase: 'released' };
  const ownsDebugger = (): boolean => debuggerRun.phase !== 'released';
  let stopWatching = (): void => {};
  const isCapturing = (): boolean => {
    const host = guest.hostWebContents;
    return guest.isBeingCaptured() && !(host && !host.isDestroyed() && host.isBeingCaptured());
  };
  const isolated = (snapshot = new RendererSharingSnapshot()): boolean => {
    if (guest.isDestroyed() || isCapturing()) return false;
    return snapshot.isolated(guest, allGuests);
  };
  const detach = (): void => {
    stopWatching();
    if (!ownsDebugger()) return;
    debuggerRun.phase = 'released';
    if (!guest.isDestroyed() && guest.debugger.isAttached()) guest.debugger.detach();
  };
  const activity = createFrameActivity({
    isDestroyed: () => guest.isDestroyed(),
    isLoading: () => guest.isLoading(),
    // Both of `transition(true)`'s own conditions, so a pause that cannot succeed costs no capture.
    isBusy: () => guest.debugger.isAttached() || !isolated(),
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
        if (!ownsDebugger()) return;
        if (guest.isDestroyed() || !guest.debugger.isAttached()) {
          debuggerRun.phase = 'released';
          return;
        }
        try {
          await within(guest.debugger.sendCommand('Debugger.disable'), 1500);
          if (ownsDebugger() && !guest.isDestroyed()) await within(guest.debugger.sendCommand('Animation.setPlaybackRate', { playbackRate: 1 }), 1500);
        } finally {
          detach();
        }
        return;
      }
      if (guest.debugger.isAttached()) throw new Error('Frame debugger is busy');
      if (!isolated()) throw new Error('Frame renderer is shared or capturing');
      guest.debugger.attach('1.3');
      debuggerRun = { phase: 'attached' };
      try {
        await within(guest.debugger.sendCommand('Debugger.enable'), 1500);
        if (!ownsDebugger() || guest.isDestroyed()) throw new Error('Frame debugger detached');
        await within(guest.debugger.sendCommand('Animation.setPlaybackRate', { playbackRate: 0 }), 1500);
        if (!ownsDebugger() || guest.isDestroyed()) throw new Error('Frame debugger detached');
        if (!isolated()) throw new Error('Frame renderer is shared or capturing');
        let confirm: () => void = () => {};
        let reject: (error: Error) => void = () => {};
        const paused = new Promise<void>((resolve, fail) => { confirm = resolve; reject = fail; });
        const message = (_event: Electron.Event, method: string): void => { if (method === 'Debugger.paused') confirm(); };
        const detached = (): void => { reject(new Error('Frame debugger detached')); };
        guest.debugger.on('message', message);
        guest.debugger.on('detach', detached);
        try {
          await within(Promise.all([
            guest.debugger.sendCommand('Debugger.pause').then(() => {
              if (ownsDebugger() && !guest.isDestroyed()) void guest.debugger.sendCommand('Runtime.evaluate', { expression: 'void 0' }).catch(() => {});
            }),
            paused,
          ]), 1500);
        } finally {
          guest.debugger.removeListener('message', message);
          guest.debugger.removeListener('detach', detached);
        }
        if (!ownsDebugger() || guest.isDestroyed() || !isolated()) throw new Error('Frame renderer is shared or unavailable');
        const run = debuggerRun;
        stopWatching = watchRendererSharing(snapshot => {
          if (run !== debuggerRun || run.phase !== 'attached' || isolated(snapshot)) return;
          run.phase = 'waking';
          void activity.refresh().catch(() => {}).finally(() => {
            if (run.phase === 'waking') run.phase = 'attached';
          });
        });
      } catch (error) {
        if (!guest.isDestroyed() && ownsDebugger() && guest.debugger.isAttached()) {
          await within(guest.debugger.sendCommand('Debugger.disable'), 1500).catch(() => {});
          if (ownsDebugger() && !guest.isDestroyed()) await within(guest.debugger.sendCommand('Animation.setPlaybackRate', { playbackRate: 1 }), 1500).catch(() => {});
        }
        detach();
        throw error;
      }
    },
  });
  activities.set(guest, activity);
  guest.debugger.on('detach', () => {
    if (!ownsDebugger()) return;
    stopWatching();
    debuggerRun.phase = 'released';
    void activity.refresh().catch(() => {});
  });
  guest.on('did-start-loading', () => { void activity.refresh().catch(() => {}); });
  guest.on('did-stop-loading', () => { void activity.refresh().catch(() => {}); });
  guest.on('destroyed', () => {
    stopWatching();
    void activity.refresh().catch(() => {});
  });
  return activity;
}

export function withFrameAwake<T>(guest: WebContents, run: () => Promise<T>): Promise<T> {
  return activities.get(guest)?.withAwake(run) ?? run();
}
