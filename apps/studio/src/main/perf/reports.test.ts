import { describe, expect, it } from 'bun:test';
import { RESOURCE_MEASURES, type AppResourcesSample } from '@studio/events';
import { createResourceReports } from './reports.js';
import { summarizeResources } from './resources.js';

function reading(memory: number, processList: 'read' | 'unavailable' = 'read') {
  return summarizeResources([{ pid: 10, processClass: 'frame', residentKb: memory * 1024, cpuSeconds: memory }], [], new Map(), {
    windowMs: 300_000, openTabs: 1, webviews: 1, uptimeMin: 5,
    onBattery: false, thermalState: 'unknown', displayHz: 60, ramBucket: 'lte_16', instrumentMs: 1, processList,
  });
}

describe('hourly resource reports', () => {
  it('sends the first reading then min, median and max for twelve five-minute samples', () => {
    const reports: AppResourcesSample[] = [];
    const reporter = createResourceReports((report) => reports.push(report));
    reporter.sample(reading(10), 60_000);
    expect(reports[0]).toMatchObject({ sample_count: 1, frame_mb: 10, frame_mb_min: 10, frame_mb_max: 10 });
    for (let index = 1; index <= 11; index += 1) reporter.sample(reading(index * 10), 60_000 + index * 300_000);
    expect(reports).toHaveLength(1);
    reporter.sample(reading(120), 3_660_000);
    expect(reports).toHaveLength(2);
    expect(reports[1]).toMatchObject({ sample_count: 12, frame_mb: 65, frame_mb_min: 10, frame_mb_max: 120, window_ms: 3_600_000, instrument_ms: 12 });
    for (const field of RESOURCE_MEASURES) {
      const median = reports[1]![field];
      expect(median).not.toBeNull();
      expect(reports[1]![`${field}_min`]).toBeLessThanOrEqual(median!);
      expect(reports[1]![`${field}_max`]).toBeGreaterThanOrEqual(median!);
    }
    expect(Object.values(reports[1]!).every((value) => typeof value !== 'number' || Number.isFinite(value))).toBe(true);
  });

  it('reports available samples after a missing hour and flushes a partial window once on stop', () => {
    const reports: AppResourcesSample[] = [];
    const reporter = createResourceReports((report) => reports.push(report));
    reporter.sample(reading(10), 0);
    reporter.sample(reading(20), 3_600_000);
    expect(reports[1]).toMatchObject({ sample_count: 1, frame_mb: 20 });
    reporter.sample(reading(30), 3_900_000);
    reporter.sample(reading(70), 4_200_000);
    reporter.stop();
    reporter.stop();
    reporter.sample(reading(999), 7_200_000);
    expect(reports).toHaveLength(3);
    expect(reports[2]).toMatchObject({ sample_count: 2, frame_mb: 50, frame_mb_min: 30, frame_mb_max: 70, window_ms: 600_000 });
  });

  it('keeps a class no reading could measure absent across the whole report', () => {
    const reports: AppResourcesSample[] = [];
    const reporter = createResourceReports((report) => reports.push(report));
    reporter.sample(reading(10, 'unavailable'), 0);
    expect(reports[0]).toMatchObject({ claude_cli_mb: null, claude_cli_mb_min: null, claude_cli_mb_max: null, frame_mb: 10 });
    reporter.sample(reading(20, 'unavailable'), 300_000);
    reporter.sample(reading(30, 'unavailable'), 3_600_000);
    expect(reports[1]).toMatchObject({
      sample_count: 2,
      claude_cli_mb: null, claude_cli_mb_min: null, claude_cli_mb_max: null,
      claude_cli_count: null, claude_cli_cpu_pct_max: null,
      frame_mb: 25, frame_mb_min: 20, frame_mb_max: 30,
    });
    expect(Object.values(reports[1]!).some((value) => Number.isNaN(value))).toBe(false);
  });

  it('does not fabricate samples on empty shutdown', () => {
    const reports: AppResourcesSample[] = [];
    const reporter = createResourceReports((report) => reports.push(report));
    reporter.stop();
    reporter.sample(reading(10), 0);
    expect(reports).toEqual([]);
  });

  it('bounds a report to twelve readings before an hour elapses', () => {
    const reports: AppResourcesSample[] = [];
    const reporter = createResourceReports((report) => reports.push(report));
    reporter.sample(reading(999), 0);
    for (let index = 1; index <= 11; index += 1) reporter.sample(reading(index), index * 1000);
    expect(reports).toHaveLength(1);
    reporter.sample(reading(12), 12_000);
    expect(reports).toHaveLength(2);
    expect(reports[1]).toMatchObject({ sample_count: 12, frame_mb_min: 1, frame_mb_max: 12 });
    reporter.sample(reading(30), 13_000);
    reporter.stop();
    expect(reports[2]).toMatchObject({ sample_count: 1, frame_mb: 30, frame_mb_min: 30, frame_mb_max: 30 });
  });
});
