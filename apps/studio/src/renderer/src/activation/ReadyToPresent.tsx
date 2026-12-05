import { useEffect, useLayoutEffect } from 'react';
import type { Screen } from './advance.js';
import { studio } from '../bridge.js';
import { observePresentedFrame } from './presented-frame.js';

export function ReadyToPresent({ screen }: { screen: Screen['kind'] }): null {
  useLayoutEffect(() => {
    if (screen !== 'pending') return observePresentedFrame();
  }, [screen]);
  useEffect(() => {
    if (screen !== 'pending') studio().uiReady();
  }, [screen]);
  useLayoutEffect(() => {
    if (screen !== 'projects' && screen !== 'onboarding') return;
    studio().uiInteractive('loading');
    let frameId: number | null = requestAnimationFrame(() => {
      if (frameId === null) return;
      frameId = null;
      studio().uiInteractive('ready');
    });
    return () => {
      if (frameId !== null) cancelAnimationFrame(frameId);
      frameId = null;
    };
  }, [screen]);
  return null;
}
