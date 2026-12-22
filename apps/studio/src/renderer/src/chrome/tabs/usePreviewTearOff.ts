import { useCallback, useEffect, useRef, useState } from 'react';
import { WINDOW_BAR_HEIGHT } from '@studio/events';

import { useChromeExpansion } from '../expansion.js';

/** No chip takes both gestures, so this never has to agree with the reorder's threshold (ONL-3777). */
const TEAR_THRESHOLD = 4;

interface Gesture {
  id: string;
  startY: number;
  /** Which chip was in front at the press: the press's own selection of `id` is not a cancel (ONL-3777). */
  baseActiveId: string;
  phase: 'pressed' | 'armed';
  /** The band is grown once per gesture, on its first move; a press that never moves grows nothing. */
  hasClaimed: boolean;
}

export interface PreviewTearOff {
  /** The chip the gesture is dragging, for the chip's own `grabbing` cursor. */
  armedId?: string;
  begin: (tabId: string, event: { clientY: number }) => void;
}

function isOutsideBand(point: { clientX: number; clientY: number }, width: number): boolean {
  return point.clientY < 0 || point.clientY > WINDOW_BAR_HEIGHT || point.clientX < 0 || point.clientX > width;
}

/** Reads the raw pointer, never the chip's transformed position (ONL-3777). */
export function usePreviewTearOff(
  ids: readonly string[],
  activeTabId: string,
  onTearOff?: (tabId: string) => void,
): PreviewTearOff {
  const [armedId, setArmedId] = useState<string | undefined>(undefined);
  const live = useRef<Gesture | null>(null);
  const expansion = useChromeExpansion();
  const activeRef = useRef(activeTabId);
  const tearRef = useRef(onTearOff);
  useEffect(() => {
    activeRef.current = activeTabId;
    tearRef.current = onTearOff;
  });

  const rest = useCallback((): void => {
    live.current = null;
    expansion.release();
    setArmedId(undefined);
  }, [expansion]);

  const begin = useCallback((tabId: string, event: { clientY: number }): void => {
    live.current = { id: tabId, startY: event.clientY, baseActiveId: activeRef.current, phase: 'pressed', hasClaimed: false };
    setArmedId(undefined);
  }, []);

  useEffect(() => {
    const onMove = (event: MouseEvent): void => {
      const current = live.current;
      if (current === null) return;
      // A move with the button up is the backstop for a release the band never saw: the drop point is unknown, so nothing tears off.
      if (event.buttons === 0) {
        rest();
        return;
      }
      if (!current.hasClaimed) {
        current.hasClaimed = true;
        // A vertical drag leaves the 36px band almost at once, so the page under the pointer has to be
        // the whole window. The first move is early enough, and a press that never moves is not a drag:
        // claiming on the press alone covered the window on every chip click (ONL-3777).
        void expansion.claim({ kind: 'full' });
      }
      if (current.phase === 'armed' || Math.abs(event.clientY - current.startY) < TEAR_THRESHOLD) return;
      current.phase = 'armed';
      setArmedId(current.id);
    };
    const onUp = (event: MouseEvent): void => {
      const current = live.current;
      if (current === null) return;
      const isTorn = current.phase === 'armed' && isOutsideBand(event, window.innerWidth);
      // Before the report, so the gesture is gone whatever the report does.
      rest();
      if (isTorn) tearRef.current?.(current.id);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      live.current = null;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [rest, expansion]);

  useEffect(() => {
    const current = live.current;
    if (current === null) return;
    const isSelectionAway = activeTabId !== current.id && activeTabId !== current.baseActiveId;
    if (isSelectionAway || !ids.includes(current.id)) rest();
  }, [ids, activeTabId, rest]);

  return { ...(armedId === undefined ? {} : { armedId }), begin };
}
