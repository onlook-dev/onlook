export type UsageTransition<Value = string> = {
  nextOwner: number;
  current: Value;
} & ({ phase: 'settled' } | { phase: 'changing'; owner: number; previous: Value });

export type UsageTransitionEvent<Value = string> =
  | { type: 'replace'; value: Value; reduced: boolean; retain?: (state: UsageTransition<Value>) => Value }
  | { type: 'finish'; owner: number }
  | { type: 'cancel' };

export interface UsageSurface {
  phase: 'closed' | 'hover' | 'pinned';
  account: string | null | undefined;
}

export type UsageSurfaceEvent =
  | { type: 'hover-open' | 'hover-close' | 'pin' | 'dismiss' }
  | { type: 'account-changed'; account: UsageSurface['account'] };

export function usageSurface(state: UsageSurface, event: UsageSurfaceEvent): UsageSurface {
  if (event.type === 'account-changed') return state.account === event.account ? state : { ...state, account: event.account };
  if (event.type === 'pin') return state.phase === 'pinned' ? state : { ...state, phase: 'pinned' };
  if (event.type !== 'dismiss' && state.phase === 'pinned') return state;
  const phase = event.type === 'hover-open' ? 'hover' : 'closed';
  return state.phase === phase ? state : { ...state, phase };
}

export function usageTransition<Value>(state: UsageTransition<Value>, event: UsageTransitionEvent<Value>): UsageTransition<Value> {
  if (event.type === 'replace') {
    if (event.value === state.current) return event.reduced ? usageTransition(state, { type: 'cancel' }) : state;
    const next = { current: event.value, nextOwner: state.nextOwner + 1 };
    return event.reduced
      ? { ...next, phase: 'settled' }
      : { ...next, phase: 'changing', owner: state.nextOwner, previous: event.retain ? event.retain(state) : state.current };
  }
  if (state.phase === 'settled') return state;
  if (event.type === 'finish' && event.owner !== state.owner) return state;
  return { phase: 'settled', nextOwner: state.nextOwner, current: state.current };
}

export interface UsageLimitRow<Limit> {
  limit: Limit;
  spaced: boolean;
  exit?: 'row' | 'section';
}

export function usageLimitRows<Limit extends { id: string }>(state: UsageTransition<UsageLimitRow<Limit>[]>): UsageLimitRow<Limit>[] {
  if (state.phase === 'settled') return state.current;
  const rows = [...state.current];
  const currentIds = new Set(state.current.map(({ limit }) => limit.id));
  for (const [index, row] of state.previous.entries()) {
    if (currentIds.has(row.limit.id)) continue;
    const exit = currentIds.size > 0 || row.exit === 'row' ? 'row' : 'section';
    rows.splice(index, 0, { ...row, exit });
  }
  return rows;
}
