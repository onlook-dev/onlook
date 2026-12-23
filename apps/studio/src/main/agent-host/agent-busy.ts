import { createPhaseClock } from '../lib/phase-clock.js';

export const AGENT_PHASES = ['idle', 'busy'] as const;
export type AgentPhase = (typeof AGENT_PHASES)[number];

export interface AgentActivity {
  note(anySessionStreaming: boolean, at?: number): void;
  totals(at?: number): Record<AgentPhase, number>;
}

const phaseOf = (anySessionStreaming: boolean): AgentPhase => (anySessionStreaming ? 'busy' : 'idle');

/** `performance.now()` by default: under `Date.now()` the figure would be in a different epoch from the resource sampler's window (ONL-3793). */
export function createAgentActivity(opening: boolean, now: () => number = () => performance.now()): AgentActivity {
  const clock = createPhaseClock(AGENT_PHASES, phaseOf(opening), now());
  return {
    note: (anySessionStreaming, at = now()) => clock.enter(phaseOf(anySessionStreaming), at),
    totals: (at = now()) => clock.totals(at),
  };
}

export const agentActivity = createAgentActivity(false);
