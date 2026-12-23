import { useRef, useState } from 'react';
import { useChromeExpansion } from './expansion.js';

/** `run` is the press the phase belongs to; every superseding step takes the next one, so a late grow cannot match. */
export interface TabLimitRefusal {
  kind: 'idle' | 'growing' | 'shown';
  run: number;
}

export type TabLimitRefusalEvent =
  | { kind: 'press' }
  | { kind: 'grown'; run: number }
  | { kind: 'dismiss' };

export const REFUSAL_AT_REST: TabLimitRefusal = { kind: 'idle', run: 0 };

export function nextTabLimitRefusal(phase: TabLimitRefusal, event: TabLimitRefusalEvent): TabLimitRefusal {
  switch (event.kind) {
    case 'press':
      // The modal covers the `+`, so a press while it is shown is the one pair the band cannot produce.
      return phase.kind === 'shown' ? phase : { kind: 'growing', run: phase.run + 1 };
    case 'grown':
      return phase.kind === 'growing' && phase.run === event.run ? { kind: 'shown', run: phase.run } : phase;
    case 'dismiss':
      return phase.kind === 'idle' ? phase : { kind: 'idle', run: phase.run + 1 };
  }
}

export interface TabLimitRefusalControl {
  /** From the press until the dismissal: the `+` holds its tooltip shut for exactly this long. */
  isOpen: boolean;
  /** The view has grown, so the dialog can be read over the app. */
  isShown: boolean;
  refuse: () => void;
  dismiss: () => void;
}

/** The band's answer to a `+` the tab limit refuses: grow the chrome view, then show the refusal over the app (ONL-3724). */
export function useTabLimitRefusal(): TabLimitRefusalControl {
  const expansion = useChromeExpansion();
  const [phase, setPhase] = useState<TabLimitRefusal>(REFUSAL_AT_REST);
  const held = useRef<TabLimitRefusal>(REFUSAL_AT_REST);
  const advance = (event: TabLimitRefusalEvent): TabLimitRefusal => {
    const next = nextTabLimitRefusal(held.current, event);
    if (next !== held.current) {
      held.current = next;
      setPhase(next);
    }
    return next;
  };
  return {
    isOpen: phase.kind !== 'idle',
    isShown: phase.kind === 'shown',
    refuse: () => {
      const next = advance({ kind: 'press' });
      if (next.kind !== 'growing') return;
      const { run } = next;
      void expansion.claim({ kind: 'full' }).then(() => { advance({ kind: 'grown', run }); });
    },
    dismiss: () => {
      if (held.current.kind === 'idle') return;
      advance({ kind: 'dismiss' });
      expansion.release();
    },
  };
}
