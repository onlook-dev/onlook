import { expect, test, spyOn } from 'bun:test';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import electron from 'electron';
import { makeStateRoot } from '@studio/fixtures';
import { initTelemetry, peekQueueForTesting, resetTelemetryForTesting, setAppForTesting } from '../telemetry/index.js';
import { startResourceSampling } from './sampler.js';
import type { PsRow } from './resources.js';

test('resource sampling owns one read, discards stopped results and cannot revive a superseded run', async () => {
  const root = makeStateRoot({ name: 'resource-lifecycle' });
  const originalKey = process.env['STUDIO_POSTHOG_KEY'];
  const originalRoot = process.env['STUDIO_STATE_ROOT'];
  process.env['STUDIO_POSTHOG_KEY'] = 'phc_test';
  process.env['STUDIO_STATE_ROOT'] = root;
  setAppForTesting({ getPath: () => root, getVersion: () => '0.0.0-test', getLocale: () => 'en-US', isPackaged: false });
  initTelemetry();
  const timers: (() => void)[] = [];
  const timeout = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
    timers.push(callback);
    return { unref() {} };
  }) as unknown as typeof setTimeout);
  const interval = spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void) => {
    timers.push(callback);
    return { unref() {} };
  }) as unknown as typeof setInterval);
  const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(() => undefined);
  const originalOn = Object.getOwnPropertyDescriptor(electron.app, 'on');
  const events = new EventEmitter();
  Object.assign(electron.app, { on: events.on.bind(events) });
  const display = spyOn(electron.screen, 'getPrimaryDisplay').mockReturnValue({ displayFrequency: 60 } as Electron.Display);
  let now = 0;
  const clock = spyOn(performance, 'now').mockImplementation(() => now);
  const pending: ReturnType<typeof Promise.withResolvers<PsRow[]>>[] = [];
  const readers = {
    readPs: () => { const read = Promise.withResolvers<PsRow[]>(); pending.push(read); return read.promise; },
    viewProcesses: () => [],
    electronProcesses: () => [{ pid: process.pid, type: 'Browser', residentKb: 1024, cpuSeconds: 0 }],
  };
  const settle = async () => { for (let turn = 0; turn < 12; turn += 1) await Promise.resolve(); };
  const reports = () => peekQueueForTesting().filter((event) => event.event === 'app_resources_sampled');
  let stop: () => void = () => undefined;
  try {
    stop = startResourceSampling(readers);
    expect(startResourceSampling(readers)).toBe(stop);
    expect(pending).toHaveLength(1);
    timers[0]!();
    timers[1]!();
    expect(pending).toHaveLength(1);
    pending[0]!.resolve([]);
    await settle();
    now = 300_000;
    timers[1]!();
    timers[1]!();
    expect(pending).toHaveLength(2);
    pending[1]!.resolve([]);
    await settle();
    expect(reports()).toHaveLength(1);
    now = 600_000;
    timers[1]!();
    pending[2]!.resolve([]);
    await settle();
    expect(reports()).toHaveLength(1);
    now = 900_000;
    timers[1]!();
    events.emit('before-quit');
    expect(reports()).toHaveLength(2);
    expect(reports()[1]?.properties).toMatchObject({ sample_count: 1, window_ms: 300_000 });
    expect(clear).toHaveBeenCalledTimes(2);
    stop = startResourceSampling(readers);
    pending[3]!.resolve([]);
    await settle();
    expect(reports()).toHaveLength(2);
    timers[1]!();
    expect(pending).toHaveLength(5);
    stop();
    pending[4]!.reject(new Error('cancelled baseline'));
    await settle();
    expect(reports()).toHaveLength(2);
  } finally {
    stop();
    timeout.mockRestore(); interval.mockRestore(); clear.mockRestore(); clock.mockRestore(); display.mockRestore();
    if (originalOn) Object.defineProperty(electron.app, 'on', originalOn);
    else Reflect.deleteProperty(electron.app, 'on');
    resetTelemetryForTesting(); setAppForTesting(undefined);
    if (originalKey === undefined) delete process.env['STUDIO_POSTHOG_KEY']; else process.env['STUDIO_POSTHOG_KEY'] = originalKey;
    if (originalRoot === undefined) delete process.env['STUDIO_STATE_ROOT']; else process.env['STUDIO_STATE_ROOT'] = originalRoot;
  }
});
