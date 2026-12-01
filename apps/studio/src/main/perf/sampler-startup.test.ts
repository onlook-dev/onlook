import { expect, it, mock, spyOn } from 'bun:test';
import electron from 'electron';
import * as childProcess from 'node:child_process';
import { makeStateRoot } from '@studio/fixtures';
import { initTelemetry, peekQueueForTesting, resetTelemetryForTesting, setAppForTesting } from '../telemetry/index.js';
import { startResourceSampling } from './sampler.js';
import { performance } from 'node:perf_hooks';

it('uses a 15-second boot ps timeout and 5-second periodic timeouts with the default readers', async () => {
  const stateRoot = makeStateRoot({ name: 'sampling-startup' });
  const originalRoot = process.env['STUDIO_STATE_ROOT'];
  const originalKey = process.env['STUDIO_POSTHOG_KEY'];
  process.env['STUDIO_STATE_ROOT'] = stateRoot;
  process.env['STUDIO_POSTHOG_KEY'] = 'phc_test';
  setAppForTesting({ getPath: () => stateRoot, getVersion: () => '0.0.0-test', getLocale: () => 'en-US', isPackaged: false });
  initTelemetry();
  const starts: (() => void)[] = [];
  const repeats: (() => void)[] = [];
  const timeout = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
    starts.push(callback);
    return { unref: () => undefined };
  }) as unknown as typeof setTimeout);
  const interval = spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void) => {
    repeats.push(callback);
    return { unref: () => undefined };
  }) as unknown as typeof setInterval);
  const calls: { file: string; args: string[]; timeout: number }[] = [];
  const execute = spyOn(childProcess, 'execFile').mockImplementation(((file: string, args: string[], options: { timeout: number }, callback: (error: null, stdout: string, stderr: string) => void) => {
    calls.push({ file, args, timeout: options.timeout });
    queueMicrotask(() => callback(null, '', ''));
    return { pid: 900000 };
  }) as unknown as typeof childProcess.execFile);
  const display = spyOn(electron.screen, 'getPrimaryDisplay').mockReturnValue({ displayFrequency: 60 } as Electron.Display);
  const originals = [
    { target: electron.app, key: 'on' },
    { target: electron.app, key: 'getAppMetrics' },
    { target: electron.webContents, key: 'getAllWebContents' },
  ].map(({ target, key }) => ({ target, key, descriptor: Object.getOwnPropertyDescriptor(target, key) }));
  const metrics = mock(() => []);
  const contents = mock(() => []);
  Object.assign(electron.app, { on: () => electron.app, getAppMetrics: metrics });
  Object.assign(electron.webContents, { getAllWebContents: contents });
  const settle = async (): Promise<void> => { for (let turn = 0; turn < 12; turn += 1) await Promise.resolve(); };
  const expectedCall = (timeout: number) => ({ file: '/bin/ps', args: ['-Ao', 'pid=,ppid=,rss=,time=,comm='], timeout });
  let clockMs = 0;
  const clock = spyOn(performance, 'now').mockImplementation(() => clockMs);
  try {
    startResourceSampling();
    await settle();
    expect(calls).toEqual([expectedCall(15_000)]);
    expect(starts).toHaveLength(1);
    clockMs = 60_000;
    starts[0]!();
    await settle();
    expect(calls).toEqual([expectedCall(15_000), expectedCall(5_000)]);
    expect(repeats).toHaveLength(1);
    clockMs = 360_000;
    repeats[0]!();
    await settle();
    expect(calls).toEqual([expectedCall(15_000), expectedCall(5_000), expectedCall(5_000)]);
    expect(metrics).toHaveBeenCalledTimes(3);
    expect(contents).toHaveBeenCalledTimes(3);
    for (let sample = 2; sample <= 12; sample += 1) {
      clockMs = 60_000 + sample * 300_000;
      repeats[0]!();
      await settle();
    }
    const reports = peekQueueForTesting().filter((event) => event.event === 'app_resources_sampled');
    expect(reports).toHaveLength(2);
    expect(reports[1]?.properties).toMatchObject({ sample_count: 12, window_ms: 3_600_000, browser_mb: 0, browser_mb_min: 0, browser_mb_max: 0 });
  } finally {
    timeout.mockRestore();
    interval.mockRestore();
    execute.mockRestore();
    display.mockRestore();
    clock.mockRestore();
    for (const { target, key, descriptor } of originals) {
      if (descriptor === undefined) Reflect.deleteProperty(target, key);
      else Object.defineProperty(target, key, descriptor);
    }
    resetTelemetryForTesting();
    setAppForTesting(undefined);
    if (originalRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
    else process.env['STUDIO_STATE_ROOT'] = originalRoot;
    if (originalKey === undefined) delete process.env['STUDIO_POSTHOG_KEY'];
    else process.env['STUDIO_POSTHOG_KEY'] = originalKey;
  }
});
