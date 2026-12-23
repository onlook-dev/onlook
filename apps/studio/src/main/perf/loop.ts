import { performance } from 'node:perf_hooks';
import { LOOP_READING_FIELDS, emptyLoopReading, type LoopReading } from '@studio/events';

/** The field's coarse period; `probe.ts` samples a short diagnostic window at 10 ms, so the two instruments' figures are not comparable (ONL-3796). */
export const LOOP_SAMPLE_MS = 250;
export const LOOP_CEILING_MS = 30_000;
export const LOOP_OVER_MS = 100;

export interface LoopWatchOverrides {
  now?: () => number;
  cpuMs?: () => number;
  streaming?: () => boolean;
}

type LoopState =
  | { phase: 'watching'; anchorMs: number; cpuAtAnchorMs: number; totals: LoopReading }
  | { phase: 'stopped' };

let agentStreaming: () => boolean = () => false;

export function setAgentStreamingProvider(provider: () => boolean): void {
  agentStreaming = provider;
}

function processorMs(): number {
  const spent = process.cpuUsage();
  return (spent.user + spent.system) / 1000;
}

function whole(totals: LoopReading): LoopReading {
  const reading = emptyLoopReading();
  for (const field of LOOP_READING_FIELDS) reading[field] = Math.round(totals[field]);
  return reading;
}

export function createLoopWatch(overrides: LoopWatchOverrides = {}): { take(): LoopReading; stop(): void } {
  const now = overrides.now ?? (() => performance.now());
  const cpuMs = overrides.cpuMs ?? processorMs;
  const streaming = overrides.streaming ?? (() => agentStreaming());
  let state: LoopState = { phase: 'watching', anchorMs: now(), cpuAtAnchorMs: cpuMs(), totals: emptyLoopReading() };
  const timer = setInterval(() => {
    if (state.phase !== 'watching') return;
    const at = now();
    const spent = cpuMs();
    const lateness = Math.max(0, at - state.anchorMs - LOOP_SAMPLE_MS);
    if (lateness >= LOOP_CEILING_MS) {
      state.totals.loop_dropped_samples += 1;
      state.totals.loop_dropped_cpu_ms += spent - state.cpuAtAnchorMs;
    } else {
      let side: 'busy' | 'idle';
      try {
        side = streaming() ? 'busy' : 'idle';
      } catch {
        side = 'idle';
      }
      state.totals[`loop_${side}_samples`] += 1;
      state.totals[`loop_${side}_lag_ms`] += lateness;
      state.totals[`loop_${side}_cpu_ms`] += spent - state.cpuAtAnchorMs;
      if (lateness >= LOOP_OVER_MS) state.totals[`loop_${side}_over_100`] += 1;
    }
    state.anchorMs = at;
    state.cpuAtAnchorMs = spent;
  }, LOOP_SAMPLE_MS);
  timer.unref();
  return {
    take() {
      if (state.phase !== 'watching') return emptyLoopReading();
      const totals = state.totals;
      state.totals = emptyLoopReading();
      state.anchorMs = now();
      state.cpuAtAnchorMs = cpuMs();
      return whole(totals);
    },
    stop() {
      if (state.phase === 'stopped') return;
      clearInterval(timer);
      state = { phase: 'stopped' };
    },
  };
}
