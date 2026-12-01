import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { WebviewTag } from 'electron';
import { bindGuestReady } from './guestReady.js';
import { ignoreRefusal } from '../../refusal.js';
import { useCameraMotion } from '../cameraMotion.js';
import { beforeTabFramesDiscarded } from './tabFrames.js';
import { studio } from '../../bridge.js';
import type { FrameLoadPhase } from './frameLoad.js';

type ActivityRun = { phase: 'scheduled' | 'requesting' | 'waiting-paint' | 'settled' | 'cancelled'; revision: number };

export function useFrameIdle(ref: RefObject<WebviewTag | null>, idle: boolean, instance: number | string, hasGuest: boolean, pictureKey = instance, seen = true, loadPhase: FrameLoadPhase = 'ready'): string | null {
  const [thumbnail, renderThumbnail] = useState<{ instance: number | string; value: string | null } | null>(null);
  const retained = useRef<typeof thumbnail>(null);
  const setThumbnail = useCallback((next: typeof thumbnail) => {
    if (retained.current?.instance === next?.instance && retained.current?.value === next?.value) return;
    retained.current = next;
    renderThumbnail(next);
  }, []);
  const captureRevision = useRef(0);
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
      const picture = await studio().framePicture({ webContentsId: guest.getWebContentsId() });
      if (!signal.aborted && navigation.current === capturedAt && typeof picture === 'string') return () => {
        if (ref.current !== guest || navigation.current !== capturedAt) return;
        captureRevision.current += 1;
        setThumbnail({ instance: pictureKey, value: picture });
      };
    } catch (error) {
      ignoreRefusal('canvas', 'frame picture')(error);
    }
  }), [ref, pictureKey, setThumbnail]);
  useEffect(() => {
    const guest = ref.current;
    if (!guest || !studio()?.frameIdle) return;
    const run: ActivityRun = { phase: 'settled', revision: 0 };
    const current = (revision: number): boolean => run.phase !== 'cancelled' && run.revision === revision;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (delay: number): void => {
      clearTimeout(timer);
      if (run.phase === 'cancelled') return;
      run.phase = 'scheduled';
      timer = setTimeout(() => { void request(); }, delay);
    };
    const request = async (): Promise<void> => {
      const requestedRevision = ++run.revision;
      run.phase = 'requesting';
      const requestedCapture = captureRevision.current;
      try {
        const result = await studio().frameIdle({ webContentsId: guest.getWebContentsId(), idle, moving: useCameraMotion.getState().moving, seen });
        if (!current(requestedRevision) || requestedCapture !== captureRevision.current || useCameraMotion.getState().moving) return;
        run.phase = 'settled';
        let soonest = result.paused !== idle ? (idle ? 5000 : 1000) : undefined;
        // A pause with no picture of its own keeps the one it has: dropping a cover is the wake's job, after paint.
        if (result.paused) { if (result.thumbnail !== undefined) setThumbnail({ instance: pictureKey, value: result.thumbnail }); }
        else {
          const hasPicture = retained.current?.instance === pictureKey && retained.current.value !== null;
          if (hasPicture && loadPhase !== 'ready') return;
          run.phase = 'waiting-paint';
          const painted = !hasPicture || studio().framePicture === undefined || await studio().framePicture({ webContentsId: guest.getWebContentsId(), afterPaint: true }) !== null;
          if (!current(requestedRevision) || requestedCapture !== captureRevision.current) return;
          run.phase = 'settled';
          if (painted) setThumbnail({ instance: pictureKey, value: null });
          else soonest = Math.min(soonest ?? 250, 250);
        }
        if (soonest !== undefined) schedule(soonest);
      } catch (error) {
        ignoreRefusal('canvas', 'frame activity')(error);
        if (!current(requestedRevision)) return;
        schedule(idle ? 5000 : 1000);
      }
    };
    const ready = (): void => {
      run.revision += 1;
      if (timer !== undefined) clearTimeout(timer);
      if (idle && !useCameraMotion.getState().moving) schedule(750);
      else void request();
    };
    const unbind = bindGuestReady(guest, ready);
    const unsubscribe = useCameraMotion.subscribe(ready);
    return () => {
      run.phase = 'cancelled';
      unbind();
      unsubscribe();
      clearTimeout(timer);
    };
  }, [ref, idle, seen, instance, hasGuest, pictureKey, loadPhase, setThumbnail]);
  return thumbnail?.instance === pictureKey ? thumbnail.value : null;
}
