import type { BaseWindow } from 'electron';
import { createPhaseClock } from '../lib/phase-clock.js';

export const PRESENCE_PHASES = ['unshown', 'hidden', 'unfocused', 'focused'] as const;

export type PresencePhase = (typeof PRESENCE_PHASES)[number];

export type PresenceWindow = Pick<BaseWindow, 'on' | 'once' | 'removeListener' | 'isFocused' | 'isVisible' | 'isMinimized'>;

export interface WindowPresence {
  track(window: PresenceWindow): void;
  totals(at?: number): Record<PresencePhase, number>;
}

export function createWindowPresence(now: () => number = () => performance.now()): WindowPresence {
  const shown = new Set<PresenceWindow>();
  const clock = createPhaseClock(PRESENCE_PHASES, 'unshown', now());

  const derive = (): PresencePhase => {
    if (shown.size === 0) return 'unshown';
    for (const window of shown) if (window.isFocused()) return 'focused';
    for (const window of shown) if (window.isVisible() && !window.isMinimized()) return 'unfocused';
    return 'hidden';
  };

  return {
    track(window) {
      const settle = (): void => clock.enter(derive(), now());
      /** A window joins at its first show: counted from creation, a launch that shows none reads as off screen for its whole life (ONL-3793). */
      const join = (): void => {
        shown.add(window);
        settle();
      };
      window.on('show', join);
      window.on('focus', settle);
      window.on('blur', settle);
      window.on('hide', settle);
      window.on('minimize', settle);
      window.on('restore', settle);
      window.once('closed', () => {
        shown.delete(window);
        settle();
        window.removeListener('show', join);
        window.removeListener('focus', settle);
        window.removeListener('blur', settle);
        window.removeListener('hide', settle);
        window.removeListener('minimize', settle);
        window.removeListener('restore', settle);
      });
    },
    totals(at = now()) {
      return clock.totals(at);
    },
  };
}

export const windowPresence: WindowPresence = createWindowPresence();
