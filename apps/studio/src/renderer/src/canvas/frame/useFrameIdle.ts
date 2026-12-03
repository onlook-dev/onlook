import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { WebviewTag } from 'electron';
import { bindGuestReady } from './guestReady.js';
import { ignoreRefusal } from '../../refusal.js';
import { useCameraMotion } from '../cameraMotion.js';
import { beforeTabFramesDiscarded } from './tabFrames.js';
import { studio } from '../../bridge.js';
import type { FrameLoadPhase } from './frameLoad.js';
import { idlePictureAfter, idlePictureValue, idlePictureWaitLeft, NO_IDLE_PICTURE, type IdlePicture, type IdlePictureEvent } from './idlePicture.js';

/** One poll of the Frame's activity: `revision` owns each answer, and a torn-down effect cancels the run (ONL-3414). */
type ActivityRun = { phase: 'running' | 'cancelled'; revision: number; timer?: ReturnType<typeof setTimeout> };

export interface FrameIdleFacts {
  readonly idle: boolean;
  readonly instance: number | string;
  readonly hasGuest: boolean;
  readonly pictureKey?: number | string;
  readonly seen?: boolean;
  readonly loadPhase?: FrameLoadPhase;
}

export function useFrameIdle(ref: RefObject<WebviewTag | null>, { idle, instance, hasGuest, pictureKey = instance, seen = true, loadPhase = 'ready' }: FrameIdleFacts): { picture: string | null; pictureFailed: () => void } {
  const [shown, render] = useState<IdlePicture>(NO_IDLE_PICTURE);
  const picture = useRef<IdlePicture>(NO_IDLE_PICTURE);
  const acknowledged = useRef<{ guest: WebviewTag; webContentsId: number; key: number | string; picture: IdlePicture; revision: number } | undefined>(undefined);
  const transition = useCallback((event: IdlePictureEvent): IdlePicture => {
    const next = idlePictureAfter(picture.current, event);
    if (next !== picture.current) {
      acknowledged.current = undefined;
      picture.current = next;
      render(next);
    }
    return next;
  }, []);
  const pictureFailed = useCallback(() => { transition({ kind: 'decode-failed' }); }, [transition]);
  // A discard waits for every Frame in the Tab, so one Frame's picture can be staged across another's
  // navigation; applied then, it would cover the page that replaced it (ONL-2987).
  const navigation = useRef(0);
  useEffect(() => {
    const guest = ref.current;
    if (!guest) return;
    const moved = (): void => { navigation.current += 1; };
    guest.addEventListener('did-start-loading', moved);
    guest.addEventListener('did-navigate', moved);
    guest.addEventListener('did-navigate-in-page', moved);
    return () => {
      if (acknowledged.current?.guest === guest) acknowledged.current = undefined;
      guest.removeEventListener('did-start-loading', moved);
      guest.removeEventListener('did-navigate', moved);
      guest.removeEventListener('did-navigate-in-page', moved);
    };
  }, [ref, instance, hasGuest]);
  useEffect(() => beforeTabFramesDiscarded(async signal => {
    const guest = ref.current;
    if (!guest || !studio()?.framePicture) return;
    const capturedAt = navigation.current;
    try {
      const value = await studio().framePicture({ webContentsId: guest.getWebContentsId() });
      if (!signal.aborted && navigation.current === capturedAt && typeof value === 'string') return () => {
        if (ref.current !== guest || navigation.current !== capturedAt) return;
        transition({ kind: 'captured', key: pictureKey, value });
      };
    } catch (error) {
      ignoreRefusal('canvas', 'frame picture')(error);
    }
  }), [ref, pictureKey, transition]);
  useEffect(() => {
    const guest = ref.current;
    if (!guest || !studio()?.frameIdle) return;
    const run: ActivityRun = { phase: 'running', revision: 0 };
    const owns = (revision: number): boolean => run.phase === 'running' && run.revision === revision;
    const schedule = (delay: number): void => {
      clearTimeout(run.timer);
      if (run.phase === 'running') run.timer = setTimeout(() => { void request(); }, delay);
    };
    const request = async (): Promise<void> => {
      const revision = ++run.revision;
      const staged = picture.current;
      try {
        const held = acknowledged.current;
        const webContentsId = guest.getWebContentsId();
        const pictureRevision = held?.guest === guest && held.webContentsId === webContentsId && held.key === pictureKey && held.picture === staged ? held.revision : 0;
        const result = await studio().frameIdle({ webContentsId, idle, moving: useCameraMotion.getState().moving, seen, pictureRevision });
        if (!owns(revision) || picture.current !== staged || useCameraMotion.getState().moving) return;
        let soonest = result.paused !== idle ? (idle ? 5000 : 1000) : undefined;
        // A pause with no picture of its own keeps the one it has: dropping a cover is the wake's job, after paint.
        if (result.paused) {
          if (result.thumbnail !== undefined) {
            const applied = transition({ kind: 'captured', key: pictureKey, value: result.thumbnail });
            if (result.pictureRevision !== undefined) acknowledged.current = { guest, webContentsId, key: pictureKey, picture: applied, revision: result.pictureRevision };
          }
        } else {
          const woken = transition({ kind: 'load', phase: loadPhase, now: Date.now() });
          // A load on its way answers for itself, so the only look this phase schedules is the one its wait ends on.
          if (woken.phase === 'waking') {
            const left = idlePictureWaitLeft(woken, Date.now()) ?? 0;
            soonest = Math.min(soonest ?? left, left);
          }
          if (woken.phase === 'waiting-paint') {
            const painted = studio().framePicture === undefined || await studio().framePicture({ webContentsId: guest.getWebContentsId(), afterPaint: true }) !== null;
            if (!owns(revision) || picture.current !== woken) return;
            // The slower idle retry cannot take this one's place, or a picture waiting on paint stays up for its delay.
            if (transition(painted ? { kind: 'painted' } : { kind: 'paint-missing', now: Date.now() }).phase === 'waiting-paint') soonest = Math.min(soonest ?? 250, 250);
          }
        }
        if (soonest !== undefined) schedule(soonest);
      } catch (error) {
        ignoreRefusal('canvas', 'frame activity')(error);
        if (!owns(revision)) return;
        const now = Date.now();
        if (!idle && !useCameraMotion.getState().moving) transition({ kind: 'load', phase: loadPhase, now });
        const waiting = transition({ kind: 'paint-missing', now });
        const retry = idle ? 5000 : 1000;
        schedule(Math.min(retry, idlePictureWaitLeft(waiting, now) ?? retry));
      }
    };
    const ready = (): void => {
      run.revision += 1;
      clearTimeout(run.timer);
      if (idle && !useCameraMotion.getState().moving) schedule(750);
      else void request();
    };
    const unbind = bindGuestReady(guest, ready);
    const unsubscribe = useCameraMotion.subscribe((state, previous) => {
      if (state.moving !== previous.moving) ready();
    });
    return () => {
      run.phase = 'cancelled';
      unbind();
      unsubscribe();
      clearTimeout(run.timer);
    };
  }, [ref, idle, seen, instance, hasGuest, pictureKey, loadPhase, transition]);
  return { picture: idlePictureValue(shown, pictureKey), pictureFailed };
}
