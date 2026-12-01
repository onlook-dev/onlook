import { isRecord } from '@studio/events';

export interface GpuProperties {
  gpu_info_phase: 'idle' | 'reading' | 'ready' | 'failed' | 'stopped';
  gpu_high_performance_requested: boolean;
  gpu_device_count: number | null;
  gpu_active_vendor_id: number | null;
  gpu_active_device_id: number | null;
  gpu_observed_at_ms: number | null;
  gpu_window_attribution: 'point-in-time' | 'stable' | 'changed-or-unobserved';
}

type GpuPhase =
  | { phase: 'idle' | 'failed' | 'stopped'; owner: number }
  | { phase: 'reading'; owner: number; timer: ReturnType<typeof setTimeout> }
  | { phase: 'ready'; owner: number; observedAt: number; facts: Pick<GpuProperties, 'gpu_device_count' | 'gpu_active_vendor_id' | 'gpu_active_device_id'> };

function deviceId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff ? value : null;
}

export function createGpuTelemetry(timeoutMs = 5_000, now = Date.now) {
  let state: GpuPhase = { phase: 'idle', owner: 0 };
  let highPerformance = false;
  let reportedState: string | undefined;
  const snapshot = (windowMs?: number): GpuProperties => {
    const attribution = windowMs === undefined ? 'point-in-time'
      : state.phase === 'ready' && state.observedAt <= now() - windowMs ? 'stable' : 'changed-or-unobserved';
    const useActive = state.phase === 'ready' && attribution !== 'changed-or-unobserved';
    return {
      gpu_info_phase: state.phase,
      gpu_high_performance_requested: highPerformance,
      gpu_device_count: state.phase === 'ready' ? state.facts.gpu_device_count : null,
      gpu_active_vendor_id: state.phase === 'ready' && useActive ? state.facts.gpu_active_vendor_id : null,
      gpu_active_device_id: state.phase === 'ready' && useActive ? state.facts.gpu_active_device_id : null,
      gpu_observed_at_ms: state.phase === 'ready' ? state.observedAt : null,
      gpu_window_attribution: attribution,
    };
  };
  const cancelRead = (): void => {
    if (state.phase === 'reading') clearTimeout(state.timer);
  };
  const reportDistinct = (report: (facts: GpuProperties) => boolean | void): void => {
    const facts = snapshot();
    const identity = JSON.stringify([facts.gpu_info_phase, facts.gpu_high_performance_requested,
      facts.gpu_device_count, facts.gpu_active_vendor_id, facts.gpu_active_device_id]);
    if (identity === reportedState) return;
    if (report(facts) !== false) reportedState = identity;
  };
  return {
    snapshot,
    refresh(read: () => Promise<unknown>, requested: boolean, report: (facts: GpuProperties) => boolean | void): void {
      if (state.phase === 'stopped') return;
      cancelRead();
      highPerformance = requested;
      const owner = state.owner + 1;
      const current = (): boolean => state.phase === 'reading' && state.owner === owner;
      const fail = (): void => {
        if (!current()) return;
        cancelRead();
        state = { phase: 'failed', owner };
        reportDistinct(report);
      };
      state = { phase: 'reading', owner, timer: setTimeout(fail, timeoutMs) };
      void Promise.resolve().then(() => current() ? read() : undefined).then((info) => {
        if (!current()) return;
        if (!isRecord(info) || !Array.isArray(info['gpuDevice'])) { fail(); return; }
        const devices = info['gpuDevice'].filter(isRecord);
        const active = devices.filter((device) => device['active'] === true);
        const device = active.length === 1 ? active[0] : undefined;
        cancelRead();
        state = { phase: 'ready', owner, observedAt: now(), facts: {
          gpu_device_count: devices.length,
          gpu_active_vendor_id: deviceId(device?.['vendorId']),
          gpu_active_device_id: deviceId(device?.['deviceId']),
        } };
        reportDistinct(report);
      }, fail);
    },
    stop(): void {
      cancelRead();
      state = { phase: 'stopped', owner: state.owner + 1 };
    },
  };
}

export const gpuTelemetry = createGpuTelemetry();
