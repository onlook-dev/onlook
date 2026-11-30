import { expect, test } from 'bun:test';
import { createGpuTelemetry, type GpuProperties } from './gpu.js';

const info = (vendorId = 0x1111) => ({ gpuDevice: [
  { active: false, vendorId: 0x2222, deviceId: 2 },
  { active: true, vendorId, deviceId: 3, driverVendor: 'untrusted' },
], machineModelName: 'untrusted' });
const settle = async () => { await new Promise<void>((resolve) => setImmediate(resolve)); };

test('GPU telemetry exports only scalar ids, device count and the applied switch', async () => {
  const probe = createGpuTelemetry();
  const reports: GpuProperties[] = [];
  probe.refresh(async () => info(), true, (facts) => reports.push(facts));
  expect(probe.snapshot().gpu_info_phase).toBe('reading');
  await settle();
  expect(reports).toEqual([{
    gpu_info_phase: 'ready', gpu_high_performance_requested: true,
    gpu_device_count: 2, gpu_active_vendor_id: 0x1111, gpu_active_device_id: 3,
  }]);
  expect(Object.values(probe.snapshot()).every((value) => value === null || ['string', 'number', 'boolean'].includes(typeof value))).toBe(true);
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

test('a superseded GPU read cannot replace the current sample', async () => {
  const probe = createGpuTelemetry();
  const stale = Promise.withResolvers<unknown>();
  const reports: GpuProperties[] = [];
  probe.refresh(() => stale.promise, false, (facts) => reports.push(facts));
  probe.refresh(async () => info(0x3333), true, (facts) => reports.push(facts));
  await settle();
  stale.resolve(info());
  await settle();
  expect(reports).toHaveLength(1);
  expect(probe.snapshot()).toMatchObject({ gpu_active_vendor_id: 0x3333, gpu_high_performance_requested: true });
});

test('stopping a GPU read ignores its late result and refuses new reads', async () => {
  const probe = createGpuTelemetry();
  const pending = Promise.withResolvers<unknown>();
  const reports: GpuProperties[] = [];
  probe.refresh(() => pending.promise, false, (facts) => reports.push(facts));
  await settle();
  probe.stop();
  pending.resolve(info());
  probe.refresh(async () => info(), true, (facts) => reports.push(facts));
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
  probe.refresh(() => pending.promise, false, (facts) => reports.push(facts));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(probe.snapshot().gpu_info_phase).toBe('failed');
  pending.resolve(info());
  await settle();
  expect(reports).toHaveLength(1);
  expect(probe.snapshot().gpu_info_phase).toBe('failed');
});
