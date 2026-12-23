import { expect, it, mock, spyOn } from 'bun:test';
import electron from 'electron';
import * as childProcess from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { makeStateRoot } from '@studio/fixtures';
import { initTelemetry, peekQueueForTesting, resetTelemetryForTesting, setAppForTesting } from '../telemetry/index.js';
import { startResourceSampling } from './sampler.js';

interface Sampling {
  calls: { file: string; args: string[]; timeout: number }[];
  starts: (() => void)[];
  repeats: (() => void)[];
  metrics: ReturnType<typeof mock>;
  contents: ReturnType<typeof mock>;
  setClock(milliseconds: number): void;
  settle(): Promise<void>;
  reports(): Record<string, unknown>[];
}

interface SamplingOptions {
  name: string;
  platform?: NodeJS.Platform;
  appMetrics?: () => unknown[];
  webContents?: () => unknown[];
}

async function withSampling(options: SamplingOptions, body: (sampling: Sampling) => Promise<void>): Promise<void> {
  const stateRoot = makeStateRoot({ name: options.name });
  const originalRoot = process.env['STUDIO_STATE_ROOT'];
  const originalKey = process.env['STUDIO_POSTHOG_KEY'];
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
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
  const interval = spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void, milliseconds: number) => {
    if (milliseconds === 300_000) repeats.push(callback);
    return { unref: () => undefined };
  }) as unknown as typeof setInterval);
  const calls: { file: string; args: string[]; timeout: number }[] = [];
  const execute = spyOn(childProcess, 'execFile').mockImplementation(((file: string, args: string[], callOptions: { timeout: number }, callback: (error: null, stdout: string, stderr: string) => void) => {
    calls.push({ file, args, timeout: callOptions.timeout });
    queueMicrotask(() => callback(null, '', ''));
    return { pid: 900000 };
  }) as unknown as typeof childProcess.execFile);
  // Every other way to start a program lands in `calls` too, so one assertion covers them all (ONL-2582).
  const others = (['spawn', 'spawnSync', 'exec', 'execSync', 'execFileSync', 'fork'] as const).map((member) => spyOn(childProcess, member).mockImplementation(((file: string) => {
    calls.push({ file: `${member} ${String(file)}`, args: [], timeout: 0 });
    throw new Error(`a reading started ${member}`);
  }) as never));
  const display = spyOn(electron.screen, 'getPrimaryDisplay').mockReturnValue({ displayFrequency: 60 } as Electron.Display);
  const originals = [
    { target: electron.app, key: 'on' },
    { target: electron.app, key: 'getAppMetrics' },
    { target: electron.webContents, key: 'getAllWebContents' },
  ].map(({ target, key }) => ({ target, key, descriptor: Object.getOwnPropertyDescriptor(target, key) }));
  const metrics = mock(options.appMetrics ?? ((): unknown[] => []));
  const contents = mock(options.webContents ?? ((): unknown[] => []));
  Object.assign(electron.app, { on: () => electron.app, getAppMetrics: metrics });
  Object.assign(electron.webContents, { getAllWebContents: contents });
  let clockMs = 0;
  const clock = spyOn(performance, 'now').mockImplementation(() => clockMs);
  if (options.platform !== undefined) Object.defineProperty(process, 'platform', { ...realPlatform, value: options.platform });
  let stop: () => void = () => undefined;
  try {
    stop = startResourceSampling();
    await body({
      calls,
      starts,
      repeats,
      metrics,
      contents,
      setClock: (milliseconds) => { clockMs = milliseconds; },
      settle: async () => { for (let turn = 0; turn < 12; turn += 1) await Promise.resolve(); },
      reports: () => peekQueueForTesting().filter((event) => event.event === 'app_resources_sampled').map((event) => event.properties),
    });
  } finally {
    stop();
    Object.defineProperty(process, 'platform', realPlatform);
    timeout.mockRestore();
    interval.mockRestore();
    execute.mockRestore();
    for (const spy of others) spy.mockRestore();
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
}

it('uses a 15-second boot ps timeout and 5-second periodic timeouts with the default readers', async () => {
  await withSampling({ name: 'sampling-startup', platform: 'darwin' }, async (sampling) => {
    const expectedCall = (timeout: number) => ({ file: '/bin/ps', args: ['-Ao', 'pid=,ppid=,rss=,time=,comm='], timeout });
    await sampling.settle();
    expect(sampling.calls).toEqual([expectedCall(15_000)]);
    expect(sampling.starts).toHaveLength(1);
    sampling.setClock(60_000);
    sampling.starts[0]!();
    await sampling.settle();
    expect(sampling.calls).toEqual([expectedCall(15_000), expectedCall(5_000)]);
    expect(sampling.repeats).toHaveLength(1);
    sampling.setClock(360_000);
    sampling.repeats[0]!();
    await sampling.settle();
    expect(sampling.calls).toEqual([expectedCall(15_000), expectedCall(5_000), expectedCall(5_000)]);
    expect(sampling.metrics).toHaveBeenCalledTimes(3);
    expect(sampling.contents).toHaveBeenCalledTimes(3);
    for (let sample = 2; sample <= 12; sample += 1) {
      sampling.setClock(60_000 + sample * 300_000);
      sampling.repeats[0]!();
      await sampling.settle();
    }
    const reports = sampling.reports();
    expect(reports).toHaveLength(2);
    expect(reports[1]).toMatchObject({
      sample_count: 12, window_ms: 3_600_000, browser_mb: 0, browser_mb_min: 0, browser_mb_max: 0,
      claude_cli_mb: 0, claude_cli_count: 0, codex_mb: 0, terminal_mb: 0,
    });
  });
});

it('starts no child process at boot or on its timer where Onlook reads no process list', async () => {
  const tab = { id: 1, isDestroyed: (): boolean => false, getType: (): string => 'window', getOSProcessId: (): number => 900001 };
  const frame = { id: 2, isDestroyed: (): boolean => false, getType: (): string => 'webview', getOSProcessId: (): number => 900002, hostWebContents: tab };
  await withSampling({
    name: 'sampling-startup-no-process-list',
    platform: 'win32',
    webContents: () => [tab, frame],
    appMetrics: () => [
      { pid: 900000, type: 'Browser', memory: { workingSetSize: 102_400 }, cpu: { cumulativeCPUUsage: 2 } },
      { pid: 900001, type: 'Tab', memory: { workingSetSize: 51_200 }, cpu: { cumulativeCPUUsage: 1 } },
      { pid: 900002, type: 'Renderer', memory: { workingSetSize: 25_600 }, cpu: { cumulativeCPUUsage: 1 } },
    ],
  }, async (sampling) => {
    await sampling.settle();
    expect(sampling.calls).toEqual([]);
    sampling.setClock(60_000);
    sampling.starts[0]!();
    await sampling.settle();
    expect(sampling.calls).toEqual([]);
    const reports = sampling.reports();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      sample_count: 1,
      browser_mb: 100, tab_mb: 50, frame_mb: 25, total_mb: 175, webviews: 1,
      claude_cli_mb: null, claude_cli_count: null, claude_cli_cpu_pct: null,
      claude_cli_mb_min: null, claude_cli_mb_max: null,
      codex_mb: null, terminal_mb: null,
    });
    sampling.setClock(360_000);
    sampling.repeats[0]!();
    await sampling.settle();
    expect(sampling.calls).toEqual([]);
    expect(sampling.metrics).toHaveBeenCalledTimes(3);
  });
});
