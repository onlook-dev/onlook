import { describe, expect, it } from 'bun:test';
import { LAST_READING_FIELDS, LOOP_READING_FIELDS, RESOURCE_MEASURES, RESOURCE_TOTALS, UNBOUNDED_RESOURCE_MEASURES, emptyLoopReading, type AppResourcesReading, type AppResourcesSample, type BoundedResourceMeasure, type LoopReading } from '@studio/events';
import { createResourceReports } from './reports.js';
import { summarizeResources } from './resources.js';

function reading(memory: number, processList: 'read' | 'unavailable' = 'read', shift = 0, loop: LoopReading = emptyLoopReading()) {
  return summarizeResources([{ pid: 10, processClass: 'frame', residentKb: memory * 1024, cpuSeconds: memory }], [], new Map(), {
    windowMs: 300_000, openTabs: 1, webviews: 1, uptimeMin: 5,
    onBattery: false, thermalState: 'unknown', displayHz: 60, ramBucket: 'lte_16', instrumentMs: 1, processList,
    hiddenMs: 200_000 - shift, unfocusedMs: 70_000 + shift, focusedMs: 30_000, agentBusyMs: 50_000 + shift,
    loop,
  });
}

/** Each field gets its own multiple of `step`, so a fold that reads the wrong field is visible. */
function loopReading(step: number): LoopReading {
  const loop = emptyLoopReading();
  for (const [index, field] of LOOP_READING_FIELDS.entries()) loop[field] = step * (index + 1);
  return loop;
}

/** Two tabs, so the largest tab's memory differs from the tab class's total. */
function tabReading(largest: number, other: number) {
  return summarizeResources(
    [
      { pid: 10, processClass: 'tab', residentKb: largest * 1024, cpuSeconds: 0 },
      { pid: 20, processClass: 'tab', residentKb: other * 1024, cpuSeconds: 0 },
    ],
    [{ pid: 10, kind: 'tab' }, { pid: 20, kind: 'tab' }],
    new Map(),
    {
      windowMs: 300_000, openTabs: 2, webviews: 0, uptimeMin: 5,
      onBattery: false, thermalState: 'unknown', displayHz: 60, ramBucket: 'lte_16', instrumentMs: 1, processList: 'read',
      hiddenMs: 200_000, unfocusedMs: 70_000, focusedMs: 30_000, agentBusyMs: 50_000,
      loop: emptyLoopReading(),
    },
  );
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
    expect(reports[1]).toMatchObject({
      sample_count: 12, frame_mb: 65, frame_mb_min: 10, frame_mb_max: 120, window_ms: 3_600_000, instrument_ms: 12,
      hidden_ms: 2_400_000, unfocused_ms: 840_000, focused_ms: 360_000, agent_busy_ms: 600_000,
    });
    for (const field of RESOURCE_MEASURES) expect(reports[1]![field]).not.toBeNull();
    const bounded = RESOURCE_MEASURES.filter((measure): measure is BoundedResourceMeasure =>
      !(UNBOUNDED_RESOURCE_MEASURES as readonly string[]).includes(measure));
    for (const field of bounded) {
      const median = reports[1]![field];
      expect(reports[1]![`${field}_min`]).toBeLessThanOrEqual(median!);
      expect(reports[1]![`${field}_max`]).toBeGreaterThanOrEqual(median!);
    }
    expect(Object.values(reports[1]!).every((value) => typeof value !== 'number' || Number.isFinite(value))).toBe(true);
  });

  it('sums every field it declares a total, so none of them reports one reading as the hour', () => {
    const reports: AppResourcesSample[] = [];
    const reporter = createResourceReports((report) => reports.push(report));
    reporter.sample(reading(10), 0);
    const folded = Array.from({ length: 12 }, (_, index) => reading(index + 1, 'read', index * 1_000, loopReading(index + 1)));
    folded.forEach((sample, index) => reporter.sample(sample, (index + 1) * 300_000));
    const durations = (Object.keys(folded[0]!) as (keyof AppResourcesReading)[]).filter((field) => field.endsWith('_ms'));
    expect([...durations].sort()).toEqual(RESOURCE_TOTALS.filter((field) => field.endsWith('_ms')).sort());
    for (const field of RESOURCE_TOTALS) {
      expect(reports[1]?.[field]).toBe(folded.reduce((total, sample) => total + sample[field], 0));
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

  it('keeps the largest tab’s memory out of the tab class’s extrema, which share its field name', () => {
    expect(tabReading(100, 40)).toMatchObject({ tab_mb: 140, tab_mb_max: 100, tab_mb_median: 40 });
    const reports: AppResourcesSample[] = [];
    const reporter = createResourceReports((report) => reports.push(report));
    reporter.sample(tabReading(100, 40), 0);
    reporter.sample(tabReading(200, 40), 300_000);
    reporter.sample(tabReading(300, 40), 3_600_000);
    expect(reports[1]).toMatchObject({
      sample_count: 2,
      tab_mb: 290,
      tab_mb_max: 250, tab_mb_max_min: 200, tab_mb_max_max: 300,
      tab_mb_median: 40,
    });
    expect((reports[1] as unknown as Record<string, unknown>)['tab_mb_min']).toBeUndefined();
  });

  it('names every field a reading actually carries in exactly one fold rule', () => {
    const named: string[] = [...RESOURCE_MEASURES, ...RESOURCE_TOTALS, ...LAST_READING_FIELDS];
    expect(named.sort()).toEqual(Object.keys(reading(10)).sort());
  });

  it('sums the main-loop figures to an hour a reader can check by hand', () => {
    const reports: AppResourcesSample[] = [];
    const reporter = createResourceReports((report) => reports.push(report));
    reporter.sample(reading(10, 'read', 0, loopReading(1)), 60_000);
    expect(reports[0]).toMatchObject({ sample_count: 1, ...loopReading(1), window_ms: 300_000, instrument_ms: 1 });
    const window = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((step) => reading(10, 'read', 0, loopReading(step)));
    for (const [index, taken] of window.entries()) reporter.sample(taken, 60_000 + (index + 1) * 300_000);
    expect(reports).toHaveLength(2);
    expect(reports[1]).toMatchObject({ sample_count: 12, loop_busy_lag_ms: 450, window_ms: 3_600_000, instrument_ms: 12 });
  });

  it('sums only the readings taken before stop', () => {
    const reports: AppResourcesSample[] = [];
    const reporter = createResourceReports((report) => reports.push(report));
    reporter.sample(reading(10, 'read', 0, loopReading(1)), 0);
    reporter.sample(reading(20, 'read', 0, loopReading(2)), 300_000);
    reporter.sample(reading(30, 'read', 0, loopReading(4)), 600_000);
    reporter.stop();
    expect(reports).toHaveLength(2);
    expect(reports[1]).toMatchObject({ sample_count: 2, loop_busy_lag_ms: 30, window_ms: 600_000 });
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
