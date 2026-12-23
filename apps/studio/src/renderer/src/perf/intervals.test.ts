import { describe, expect, it } from 'bun:test';
import { intervals, mergeIntervals, noteInterval, percentile, within } from './intervals.js';

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let drawn = Math.imul(state ^ (state >>> 15), 1 | state);
    drawn = (drawn + Math.imul(drawn ^ (drawn >>> 7), 61 | drawn)) ^ drawn;
    return ((drawn ^ (drawn >>> 14)) >>> 0) / 4294967296;
  };
}

const FINE_STEP = 1 / 128;

function onGrid(ms: number): number {
  return ms < 64 ? Math.floor(ms / FINE_STEP) * FINE_STEP : Math.floor(ms / 0.5) * 0.5;
}

function held(samples: readonly number[]) {
  const counts = intervals();
  for (const sample of samples) noteInterval(counts, sample);
  return counts;
}

/** The nearest-rank percentile the pan summary took over a retained, sorted sample array. */
function retained(samples: readonly number[], rank: number): number {
  const sorted = [...samples].sort((left, right) => left - right);
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil(rank * sorted.length) - 1)] ?? 0;
}

describe('the interval histogram', () => {
  it('reports the same percentiles as a retained array for samples on its grid', () => {
    const random = seeded(7);
    for (let set = 0; set < 1_000; set += 1) {
      const samples = Array.from({ length: 200 }, () => onGrid(random() < 0.7 ? random() * 64 : random() * 4_000));
      const counts = held(samples);
      for (const rank of [0.1, 0.5, 0.95, 0.99]) {
        expect(percentile(counts, rank)).toBe(retained(samples, rank));
      }
    }
  });

  it('keeps the rounded percentiles exact for samples off its grid, and the tenth never above', () => {
    const random = seeded(11);
    for (let set = 0; set < 1_000; set += 1) {
      const samples = Array.from({ length: 200 }, () => (random() < 0.7 ? random() * 64 : random() * 4_000));
      const counts = held(samples);
      for (const rank of [0.5, 0.95, 0.99]) {
        expect(Math.round(percentile(counts, rank))).toBe(Math.round(retained(samples, rank)));
      }
      const tenth = percentile(counts, 0.1);
      const trueTenth = retained(samples, 0.1);
      expect(tenth).toBeLessThanOrEqual(trueTenth);
      expect(trueTenth - tenth).toBeLessThan(0.5);
    }
  });

  it('rounds a percentile the way a retained sample either side of a half-millisecond does', () => {
    for (const sample of [16.4999, 16.5, 16.5001, 0.4999, 0.5, 99.9999, 100.5]) {
      expect(Math.round(percentile(held([sample]), 0.5))).toBe(Math.round(sample));
    }
  });

  it('counts a sample into the same band a retained value falls in', () => {
    const samples = [19.9, 19.999, 20, 20.1, 32.9, 33, 33.1, 49.9, 50, 99.9, 100, 100.1, 5_000];
    const counts = held(samples);
    const bands: ReadonlyArray<readonly [number, number]> = [
      [0, 20],
      [20, 33],
      [33, 50],
      [50, 100],
      [100, Infinity],
    ];
    for (const [low, high] of bands) {
      expect(within(counts, low, high)).toBe(samples.filter((sample) => sample >= low && sample < high).length);
    }
  });

  it('keeps the largest sample exactly, and answers the least one it saw past its ceiling', () => {
    const counts = held([8, 8, 8, 8, 8, 8, 8, 8, 9_000.4, 30_000.6]);
    expect(counts.largest).toBe(30_000.6);
    expect(percentile(counts, 0.95)).toBe(9_000.4);
    expect(within(counts, 100, Infinity)).toBe(2);
  });

  it('answers zero for everything before it holds a sample', () => {
    const counts = intervals();
    expect(counts.count).toBe(0);
    expect(counts.largest).toBe(0);
    expect(percentile(counts, 0.5)).toBe(0);
    expect(within(counts, 0, 20)).toBe(0);
    expect(counts.buckets.size).toBe(0);
  });

  it('merges to the same answers as noting every sample into one histogram', () => {
    const random = seeded(23);
    const left = Array.from({ length: 150 }, () => onGrid(random() * 120));
    const right = Array.from({ length: 90 }, () => onGrid(random() * 4_000));
    const merged = held(left);
    mergeIntervals(merged, held(right));
    const together = held([...left, ...right]);
    expect(merged.count).toBe(together.count);
    expect(merged.largest).toBe(together.largest);
    expect(within(merged, 0, 20)).toBe(within(together, 0, 20));
    for (const rank of [0.1, 0.5, 0.95, 0.99]) {
      expect(percentile(merged, rank)).toBe(percentile(together, rank));
    }
  });

  it('holds no more buckets than the values it saw, however many samples arrive', () => {
    const random = seeded(29);
    const distinct = Array.from({ length: 500 }, () => onGrid(random() * 64));
    const counts = intervals();
    for (let sample = 0; sample < 1_000_000; sample += 1) {
      noteInterval(counts, distinct[sample % distinct.length]!);
    }
    expect(counts.count).toBe(1_000_000);
    expect(counts.buckets.size).toBeLessThanOrEqual(new Set(distinct).size);

    const wide = intervals();
    for (let sample = 0; sample < 200_000; sample += 1) noteInterval(wide, random() * 60_000);
    expect(wide.buckets.size).toBeLessThanOrEqual(16_385);
  });
});
