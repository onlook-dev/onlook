export type UsageTransition = {
  nextOwner: number;
  current: string;
} & ({ phase: 'settled' } | { phase: 'changing'; owner: number; previous: string });

export type UsageTransitionEvent =
  | { type: 'replace'; value: string; reduced: boolean }
  | { type: 'finish'; owner: number }
  | { type: 'cancel' };

export type UsageSurface = 'closed' | 'hover' | 'pinned';
export type UsageSurfaceEvent = 'hover-open' | 'hover-close' | 'pin' | 'dismiss';

export function usageSurface(state: UsageSurface, event: UsageSurfaceEvent): UsageSurface {
  if (event === 'pin') return 'pinned';
  if (event === 'dismiss') return 'closed';
  if (state === 'pinned') return state;
  return event === 'hover-open' ? 'hover' : 'closed';
}

export function usageTransition(state: UsageTransition, event: UsageTransitionEvent): UsageTransition {
  if (event.type === 'replace') {
    if (event.value === state.current) return event.reduced ? usageTransition(state, { type: 'cancel' }) : state;
    const next = { current: event.value, nextOwner: state.nextOwner + 1 };
    return event.reduced
      ? { ...next, phase: 'settled' }
      : { ...next, phase: 'changing', owner: state.nextOwner, previous: state.current };
  }
  if (state.phase === 'settled') return state;
  if (event.type === 'finish' && event.owner !== state.owner) return state;
  return { phase: 'settled', nextOwner: state.nextOwner, current: state.current };
}
