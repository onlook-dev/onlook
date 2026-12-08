export type UsageTransition<Value = string> = {
  nextOwner: number;
  current: Value;
} & ({ phase: 'settled' } | { phase: 'changing'; owner: number; previous: Value });

export type UsageTransitionEvent<Value = string> =
  | { type: 'replace'; value: Value; reduced: boolean }
  | { type: 'revise'; value: Value }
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

export function usageTransition<Value>(state: UsageTransition<Value>, event: UsageTransitionEvent<Value>): UsageTransition<Value> {
  if (event.type === 'revise') return { ...state, current: event.value };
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
