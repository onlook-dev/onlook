import { expect, test } from 'bun:test';
import { createGpuTelemetry, type GpuProperties } from './gpu.js';

const info = (vendorId = 0x1111) => ({ gpuDevice: [
  { active: false, vendorId: 0x2222, deviceId: 2 },
  { active: true, vendorId, deviceId: 3, driverVendor: 'untrusted' },
], machineModelName: 'untrusted' });
const settle = async () => { await new Promise<void>((resolve) => setImmediate(resolve)); };

test('GPU telemetry exports only scalar ids, device count and the applied switch', async () => {
  const probe = createGpuTelemetry(5_000, () => 100);
  const reports: GpuProperties[] = [];
  probe.refresh(async () => info(), true, (facts) => { reports.push(facts); });
  expect(probe.snapshot().gpu_info_phase).toBe('reading');
  await settle();
  expect(reports).toEqual([{
    gpu_info_phase: 'ready', gpu_high_performance_requested: true,
    gpu_device_count: 2, gpu_active_vendor_id: 0x1111, gpu_active_device_id: 3,
    gpu_observed_at_ms: 100, gpu_window_attribution: 'point-in-time',
  }]);
  expect(Object.values(probe.snapshot()).every((value) => value === null || ['string', 'number', 'boolean'].includes(typeof value))).toBe(true);
});

test('GPU changes during an aggregated gesture window are not attributed to the new GPU', async () => {
  let at = 100;
  const probe = createGpuTelemetry(5_000, () => at);
  probe.refresh(async () => info(), false, () => undefined);
  await settle();
  at = 500;
  expect(probe.snapshot(300)).toMatchObject({ gpu_window_attribution: 'stable', gpu_active_vendor_id: 0x1111 });
  probe.refresh(async () => info(0x3333), false, () => undefined);
  await settle();
  at = 600;
  expect(probe.snapshot(300)).toMatchObject({ gpu_window_attribution: 'changed-or-unobserved', gpu_active_vendor_id: null, gpu_active_device_id: null });
  expect(probe.snapshot()).toMatchObject({ gpu_window_attribution: 'point-in-time', gpu_active_vendor_id: 0x3333 });
  at = 900;
  expect(probe.snapshot(300)).toMatchObject({ gpu_window_attribution: 'stable', gpu_active_vendor_id: 0x3333 });
});

test('GPU telemetry reports an unchanged GPU once while refreshing its observation time', async () => {
  let at = 100;
  const probe = createGpuTelemetry(5_000, () => at);
  const reports: GpuProperties[] = [];
  const report = (facts: GpuProperties) => { reports.push(facts); };
  probe.refresh(async () => info(), true, report);
  await settle();
  at = 120;
  probe.refresh(async () => ({ ...info(), machineModelName: 'different' }), true, report);
  await settle();
  expect(reports).toHaveLength(1);
  expect(reports[0]?.gpu_observed_at_ms).toBe(100);
  expect(probe.snapshot().gpu_observed_at_ms).toBe(120);
  at = 130;
  expect(probe.snapshot(20).gpu_window_attribution).toBe('changed-or-unobserved');
});

test.each([
  { value: info(0x3333), requested: false },
  { value: { gpuDevice: [{ active: false, vendorId: 0x2222, deviceId: 2 }, { active: true, vendorId: 0x1111, deviceId: 4 }] }, requested: false },
  { value: { gpuDevice: [{ active: true, vendorId: 0x1111, deviceId: 3 }] }, requested: false },
  { value: info(), requested: true },
])('GPU telemetry reports each distinct state and a return to the prior state: %j', async ({ value, requested }) => {
  const probe = createGpuTelemetry();
  const reports: GpuProperties[] = [];
  const report = (facts: GpuProperties) => { reports.push(facts); };
  probe.refresh(async () => info(), false, report);
  await settle();
  probe.refresh(async () => value, requested, report);
  await settle();
  probe.refresh(async () => value, requested, report);
  await settle();
  expect(reports).toHaveLength(2);
  probe.refresh(async () => info(), false, report);
  await settle();
  expect(reports).toHaveLength(3);
  expect(reports[2]).toMatchObject({ gpu_info_phase: 'ready', gpu_high_performance_requested: false,
    gpu_device_count: 2, gpu_active_vendor_id: 0x1111, gpu_active_device_id: 3 });
});

test('GPU telemetry reports repeated failures once and reports recovery', async () => {
  const probe = createGpuTelemetry();
  const reports: GpuProperties[] = [];
  const report = (facts: GpuProperties) => { reports.push(facts); };
  probe.refresh(async () => info(), false, report);
  await settle();
  probe.refresh(async () => null, false, report);
  await settle();
  probe.refresh(async () => { throw new Error('untrusted'); }, false, report);
  await settle();
  expect(reports.map((facts) => facts.gpu_info_phase)).toEqual(['ready', 'failed']);
  probe.refresh(async () => info(), false, report);
  await settle();
  expect(reports.map((facts) => facts.gpu_info_phase)).toEqual(['ready', 'failed', 'ready']);
});

test('GPU telemetry reports an unchanged state after consent accepts it', async () => {
  const probe = createGpuTelemetry();
  const reports: GpuProperties[] = [];
  let accepted = false;
  const report = (facts: GpuProperties) => {
    if (!accepted) return false;
    reports.push(facts);
    return true;
  };
  probe.refresh(async () => info(), false, report);
  await settle();
  expect(reports).toEqual([]);
  accepted = true;
  probe.refresh(async () => info(), false, report);
  await settle();
  probe.refresh(async () => info(), false, report);
  await settle();
  expect(reports).toHaveLength(1);
});

test.each([
  { gpuDevice: [] },
  { gpuDevice: [{ active: false, vendorId: 1, deviceId: 2 }] },
  { gpuDevice: [{ active: true, vendorId: 'untrusted', deviceId: -1 }] },
  { gpuDevice: [{ active: true, vendorId: 1 }, { active: true, vendorId: 2 }] },
])('GPU telemetry never guesses an active device or forwards invalid ids: %j', async (value) => {
  const probe = createGpuTelemetry();
  probe.refresh(async () => value, false, () => undefined);
  await settle();
  expect(probe.snapshot()).toMatchObject({ gpu_info_phase: 'ready', gpu_active_vendor_id: null, gpu_active_device_id: null });
});

test.each(['resolve', 'reject'] as const)('a superseded GPU read cannot replace the current sample on %s', async (outcome) => {
  const probe = createGpuTelemetry();
  const stale = Promise.withResolvers<unknown>();
  const current = Promise.withResolvers<unknown>();
  const reports: GpuProperties[] = [];
  let reads = 0;
  probe.refresh(() => { reads += 1; return stale.promise; }, false, (facts) => { reports.push(facts); });
  await settle();
  expect(reads).toBe(1);
  probe.refresh(() => { reads += 1; return current.promise; }, true, (facts) => { reports.push(facts); });
  await settle();
  expect(reads).toBe(2);
  if (outcome === 'resolve') stale.resolve(info());
  else stale.reject(new Error('untrusted'));
  await settle();
  expect(reports).toEqual([]);
  expect(probe.snapshot()).toMatchObject({ gpu_info_phase: 'reading', gpu_active_vendor_id: null, gpu_high_performance_requested: true });
  current.resolve(info(0x3333));
  await settle();
  expect(reports).toHaveLength(1);
  expect(probe.snapshot()).toMatchObject({ gpu_active_vendor_id: 0x3333, gpu_high_performance_requested: true });
});

test.each([null, {}, { gpuDevice: 'untrusted' }])('malformed GPU responses fail without retaining prior ids: %j', async (value) => {
  const probe = createGpuTelemetry();
  probe.refresh(async () => info(), false, () => undefined);
  await settle();
  probe.refresh(async () => value, false, () => undefined);
  expect(probe.snapshot().gpu_active_vendor_id).toBeNull();
  await settle();
  expect(probe.snapshot()).toMatchObject({ gpu_info_phase: 'failed', gpu_active_vendor_id: null, gpu_device_count: null });
});

test('stopping a GPU read ignores its late result and refuses new reads', async () => {
  const probe = createGpuTelemetry();
  const pending = Promise.withResolvers<unknown>();
  const reports: GpuProperties[] = [];
  probe.refresh(() => pending.promise, false, (facts) => { reports.push(facts); });
  await settle();
  probe.stop();
  pending.resolve(info());
  probe.refresh(async () => info(), true, (facts) => { reports.push(facts); });
  await settle();
  expect(reports).toEqual([]);
  expect(probe.snapshot().gpu_info_phase).toBe('stopped');
});

test('GPU read failures settle without exporting error text and can recover', async () => {
  const probe = createGpuTelemetry();
  probe.refresh(() => { throw new Error('untrusted'); }, false, () => undefined);
  await settle();
  expect(probe.snapshot()).toMatchObject({ gpu_info_phase: 'failed', gpu_active_vendor_id: null });
  probe.refresh(async () => info(), false, () => undefined);
  await settle();
  expect(probe.snapshot().gpu_info_phase).toBe('ready');
});

test('a timed-out GPU request cannot apply a late result', async () => {
  const probe = createGpuTelemetry(1);
  const pending = Promise.withResolvers<unknown>();
  const reports: GpuProperties[] = [];
  probe.refresh(() => pending.promise, false, (facts) => { reports.push(facts); });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(probe.snapshot().gpu_info_phase).toBe('failed');
  pending.resolve(info());
  await settle();
  expect(reports).toHaveLength(1);
  expect(probe.snapshot().gpu_info_phase).toBe('failed');
});
