export interface PhaseClock<Phase extends string> {
  enter(phase: Phase, at: number): void;
  totals(at: number): Record<Phase, number>;
}

/** Cumulative for life: a window is the difference between two `totals()`, so there is no reset to get wrong (ONL-3793). */
export function createPhaseClock<Phase extends string>(phases: readonly Phase[], opening: Phase, at: number): PhaseClock<Phase> {
  const closed = new Map<Phase, number>(phases.map((phase) => [phase, 0]));
  let open = opening;
  let since = at;
  return {
    enter(phase, at) {
      if (phase === open) return;
      closed.set(open, (closed.get(open) ?? 0) + (at - since));
      open = phase;
      since = at;
    },
    totals(at) {
      const entries = phases.map((phase) => [phase, (closed.get(phase) ?? 0) + (phase === open ? at - since : 0)] as const);
      return Object.fromEntries(entries) as Record<Phase, number>;
    },
  };
}
