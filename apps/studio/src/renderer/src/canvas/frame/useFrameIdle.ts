import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { WebviewTag } from 'electron';
import type { FrameIdleResult } from '@studio/events';
import { bindGuestReady } from './guestReady.js';
import { ignoreRefusal } from '../../refusal.js';
import { useCameraMotion } from '../cameraMotion.js';
import { beforeTabFramesDiscarded } from './tabFrames.js';
import { studio } from '../../bridge.js';
import type { FrameLoadPhase } from './frameLoad.js';
import { idlePictureAfter, idlePictureValue, idlePictureWaitLeft, NO_IDLE_PICTURE, type IdlePicture, type IdlePictureEvent } from './idlePicture.js';

type ActivityRun = { phase: 'running' | 'cancelled'; revision: number; requestId: number; timer?: ReturnType<typeof setTimeout> };

let activityRequests = 0;

function nextActivityRequest(): number {
  activityRequests += 1;
  return activityRequests;
}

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
    const run: ActivityRun = { phase: 'running', revision: 0, requestId: 0 };
    const owns = (revision: number): boolean => run.phase === 'running' && run.revision === revision;
    const schedule = (delay: number, next: () => Promise<void>): void => {
      clearTimeout(run.timer);
      if (run.phase === 'running') run.timer = setTimeout(() => { void next(); }, delay);
    };
    const apply = async (result: FrameIdleResult): Promise<void> => {
      if (run.phase !== 'running') return;
      const revision = ++run.revision;
      clearTimeout(run.timer);
      if (useCameraMotion.getState().moving) return;
      try {
        const webContentsId = guest.getWebContentsId();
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
            schedule(left, () => apply(result));
          }
          if (woken.phase === 'waiting-paint') {
            const painted = studio().framePicture === undefined || await studio().framePicture({ webContentsId: guest.getWebContentsId(), afterPaint: true }) !== null;
            if (!owns(revision) || picture.current !== woken) return;
            if (transition(painted ? { kind: 'painted' } : { kind: 'paint-missing', now: Date.now() }).phase === 'waiting-paint') schedule(250, () => apply(result));
          }
        }
      } catch (error) {
        ignoreRefusal('canvas', 'frame activity')(error);
        if (!owns(revision)) return;
        const next = transition({ kind: 'paint-missing', now: Date.now() });
        if (idlePictureWaitLeft(next, Date.now()) !== undefined) schedule(250, () => apply(result));
      }
    };
    const request = async (): Promise<void> => {
      if (run.phase !== 'running') return;
      const revision = ++run.revision;
      const requestId = nextActivityRequest();
      run.requestId = requestId;
      const staged = picture.current;
      try {
        const held = acknowledged.current;
        const webContentsId = guest.getWebContentsId();
        const pictureRevision = held?.guest === guest && held.webContentsId === webContentsId && held.key === pictureKey && held.picture === staged ? held.revision : 0;
        const result = await studio().frameIdle({ webContentsId, requestId, idle, moving: useCameraMotion.getState().moving, seen, pictureRevision });
        if (owns(revision) && picture.current === staged) await apply(result);
      } catch (error) {
        ignoreRefusal('canvas', 'frame activity')(error);
        if (!owns(revision)) return;
        const next = transition({ kind: 'paint-missing', now: Date.now() });
        const left = idlePictureWaitLeft(next, Date.now());
        if (left !== undefined) schedule(left, () => apply({ paused: false }));
      }
    };
    const ready = (): void => {
      if (run.phase !== 'running') return;
      run.revision += 1;
      clearTimeout(run.timer);
      run.requestId = 0;
      if (idle && !useCameraMotion.getState().moving) schedule(750, request);
      else void request();
    };
    const unlisten = studio().onFrameIdleChanged?.(state => {
      if (run.phase !== 'running' || state.requestId !== run.requestId || state.webContentsId !== guest.getWebContentsId()) return;
      void apply(state);
    });
    const unbind = bindGuestReady(guest, ready);
    const unsubscribe = useCameraMotion.subscribe((state, previous) => {
      if (state.moving !== previous.moving) ready();
    });
    return () => {
      run.phase = 'cancelled';
      unbind();
      unsubscribe();
      unlisten?.();
      clearTimeout(run.timer);
    };
  }, [ref, idle, seen, instance, hasGuest, pictureKey, loadPhase, transition]);
  return { picture: idlePictureValue(shown, pictureKey), pictureFailed };
}
