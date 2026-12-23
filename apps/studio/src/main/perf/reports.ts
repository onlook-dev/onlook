import { RESOURCE_MEASURES, SUMMED_READING_FIELDS, UNBOUNDED_RESOURCE_MEASURES, type AppResourcesReading, type AppResourcesSample, type BoundedResourceMeasure, type ResourceMeasure, type SummedReadingField } from '@studio/events';

const REPORT_MS = 60 * 60_000;
const MAX_SAMPLES = 12;

type ReportState =
  | { phase: 'first' }
  | { phase: 'collecting'; sentAt: number; samples: AppResourcesReading[] }
  | { phase: 'stopped' };

type Folded = Pick<AppResourcesSample, ResourceMeasure | `${BoundedResourceMeasure}_${'min' | 'max'}`>;

const UNBOUNDED: ReadonlySet<ResourceMeasure> = new Set(UNBOUNDED_RESOURCE_MEASURES);

/** A measure no reading in the window could take stays absent, so an unmeasured class never folds to zero (ONL-2582). */
function summarize(samples: readonly AppResourcesReading[]): AppResourcesSample {
  const folded = {} as Record<ResourceMeasure | `${ResourceMeasure}_${'min' | 'max'}`, number | null>;
  for (const measure of RESOURCE_MEASURES) {
    const sorted = samples
      .map((sample) => sample[measure])
      .filter((value): value is number => value !== null)
      .sort((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    folded[measure] = sorted.length === 0 ? null : Math.round(sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!);
    if (UNBOUNDED.has(measure)) continue;
    folded[`${measure}_min`] = sorted[0] ?? null;
    folded[`${measure}_max`] = sorted.at(-1) ?? null;
  }
  const summed = {} as Record<SummedReadingField, number>;
  for (const field of SUMMED_READING_FIELDS) {
    summed[field] = samples.reduce((total, sample) => total + sample[field], 0);
  }
  return {
    ...samples.at(-1)!, ...(folded as Folded), ...summed,
    sample_count: samples.length,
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
