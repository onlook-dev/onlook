import { createContext, useContext, useEffect, useRef } from 'react';
import type { ChromeSlots, ChromeSlotsPush } from '@studio/events';

import { TAB_ID, isTabView } from '../tabIdentity.js';
import { studio } from '../bridge.js';

export const BlockedWindowBarContext = createContext(false);
export const WindowBarPhaseContext = createContext<'thawing' | 'live'>('live');

type Publication = Pick<ChromeSlotsPush, 'slots' | 'phase'>;
const publishers = new Map<object, Publication>();

function publishSlots(): void {
  const publication = [...publishers.values()].at(-1) ?? { slots: {}, phase: 'thawing' };
  studio().chromeSlots({ tabId: TAB_ID, ...publication });
}

/** `slots` is a dependency: an unmemoized object pushes across the process boundary on every render (ONL-2206). */
export function useFillWindowBar(slots: ChromeSlots, phase: 'thawing' | 'live' = 'live'): void {
  const publisher = useRef<object>({}).current;
  const blocked = useContext(BlockedWindowBarContext);
  const screenPhase = useContext(WindowBarPhaseContext);
  const effectivePhase = screenPhase === 'thawing' ? screenPhase : phase;
  const effectiveSlots = blocked ? BLENDED_BAND : slots;
  useEffect(() => {
    if (!isTabView) return;
    publishers.set(publisher, { slots: effectiveSlots, phase: effectivePhase });
    publishSlots();
  }, [effectiveSlots, effectivePhase, publisher]);

  useEffect(() => {
    if (!isTabView) return;
    return () => {
      const wasOwner = [...publishers.keys()].at(-1) === publisher;
      publishers.delete(publisher);
      if (wasOwner) publishSlots();
    };
  }, [publisher]);
}

const BLENDED_BAND: ChromeSlots = { blendsIntoScreen: true };

/** Mounted beside the screen, never inside `OnboardingShell`: that shell remounts between the setup steps, and its cleanup push would blink the band black between the two (ONL-2625). */
export function BlendedWindowBar(): null {
  useFillWindowBar(BLENDED_BAND);
  return null;
}
