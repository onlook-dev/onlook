import { RESOURCE_MEASURES, type AppResourcesReading, type AppResourcesSample, type ResourceMeasure } from '@studio/events';

const REPORT_MS = 60 * 60_000;
const MAX_SAMPLES = 12;

type ReportState =
  | { phase: 'first' }
  | { phase: 'collecting'; sentAt: number; samples: AppResourcesReading[] }
  | { phase: 'stopped' };

function summarize(samples: readonly AppResourcesReading[]): AppResourcesSample {
  const medians = {} as Record<ResourceMeasure, number>;
  const bounds = {} as Record<`${ResourceMeasure}_${'min' | 'max'}`, number>;
  for (const measure of RESOURCE_MEASURES) {
    const sorted = samples.map((sample) => sample[measure]).sort((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    medians[measure] = Math.round(sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!);
    bounds[`${measure}_min`] = sorted[0]!;
    bounds[`${measure}_max`] = sorted.at(-1)!;
  }
  return {
    ...samples.at(-1)!, ...medians, ...bounds,
    sample_count: samples.length,
    window_ms: samples.reduce((total, sample) => total + sample.window_ms, 0),
    instrument_ms: samples.reduce((total, sample) => total + sample.instrument_ms, 0),
  };
}

export function createResourceReports(send: (report: AppResourcesSample) => void): {
  sample(reading: AppResourcesReading, at: number): void;
  stop(): void;
} {
  let state: ReportState = { phase: 'first' };
  return {
    sample(reading, at) {
      if (state.phase === 'stopped') return;
      if (state.phase === 'first') {
        state = { phase: 'collecting', sentAt: at, samples: [] };
        send(summarize([reading]));
        return;
      }
      state.samples.push(reading);
      if (state.samples.length < MAX_SAMPLES && at - state.sentAt < REPORT_MS) return;
      const samples = state.samples;
      state = { phase: 'collecting', sentAt: at, samples: [] };
      send(summarize(samples));
    },
    stop() {
      const closing = state;
      state = { phase: 'stopped' };
      if (closing.phase === 'collecting' && closing.samples.length > 0) send(summarize(closing.samples));
    },
  };
}
