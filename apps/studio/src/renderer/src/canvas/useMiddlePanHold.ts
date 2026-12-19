import { useEffect } from 'react';

import { useCanvasStore } from './store.js';

/**
 * A middle-button drag pans in every tool, the second way into the momentary pan Space gives.
 *
 * React Flow does the pan itself (`Canvas` hands it the button); this reports the hold so the
 * cursors, a frame's shield and the toolbar read the gesture exactly as they read a Space hold.
 * The press is only taken over the canvas: a middle click anywhere else is the system's.
 */
export function useMiddlePanHold(): void {
  useEffect(() => {
    const set = (isHeld: boolean): void => {
      useCanvasStore.getState().setMiddlePanning(isHeld);
    };

    const overCanvas = (event: Event): boolean =>
      event.target instanceof Element && event.target.closest('.react-flow') !== null;

    // The press is cancelled, not stopped: d3-zoom still sees it and pans, and Chromium's middle-click
    // autoscroll — which would otherwise paint its four-arrow badge over the canvas — never starts.
    const onMouseDown = (event: MouseEvent): void => {
      if (event.button !== 1 || !overCanvas(event)) return;
      event.preventDefault();
      set(true);
    };

    // A release delivered to another window never arrives: without this a ⌘-tab mid-hold latches the hand on.
    const onRelease = (): void => {
      set(false);
    };

    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('mouseup', onRelease, true);
    window.addEventListener('pointercancel', onRelease, true);
    window.addEventListener('blur', onRelease);
    // A middle click over a link would otherwise open a tab or paste on Linux; over the canvas it is a pan.
    window.addEventListener('auxclick', onRelease, true);
    return () => {
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('mouseup', onRelease, true);
      window.removeEventListener('pointercancel', onRelease, true);
      window.removeEventListener('blur', onRelease);
      window.removeEventListener('auxclick', onRelease, true);
      set(false);
    };
  }, []);
}
