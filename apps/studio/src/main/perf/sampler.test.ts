import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import electron from 'electron';
import { EventEmitter } from 'node:events';
import * as childProcess from 'node:child_process';
import type { execFile } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { LOOP_READING_FIELDS } from '@studio/events';
import { makeStateRoot } from '@studio/fixtures';
import { peekLinesForTesting, recordLinesForTesting, resetLogForTesting } from '../log/index.js';
import { initTelemetry, onTelemetryIdentityChanged, peekQueueForTesting, refreshTelemetryConsent, resetTelemetryForTesting, setAppForTesting } from '../telemetry/index.js';
import { resetSettingsCache, setAnalyticsEnabled } from '../settings/state.js';
import { readPs, readResourceProcesses, refreshResourceSampling, reportResourceSampleFailure, setResourceReadingRecorder, startResourceSampling, stopResourceSampling } from './sampler.js';
import { LOOP_SAMPLE_MS } from './loop.js';
import type { PsRow } from './resources.js';
import { createQuitTeardown } from '../quit-teardown.js';
import { agentActivity } from '../agent-host/agent-busy.js';
import { windowPresence, type PresenceWindow } from '../window/presence.js';

const SPAWN_MEMBERS = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] as const;

/** Every way to start a program, not only the one the reading uses today (ONL-2582). */
function watchChildProcesses(): { started: string[]; restore: () => void } {
  const started: string[] = [];
  const spies = SPAWN_MEMBERS.map((member) => spyOn(childProcess, member).mockImplementation(((file: string) => {
    started.push(`${member} ${String(file)}`);
    throw new Error(`a reading started ${member}`);
  }) as never));
  return { started, restore: () => { for (const spy of spies) spy.mockRestore(); } };
}

function psCommand(error: Error | null, stdout = '', stderr = ''): typeof execFile {
  return ((_file: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
    queueMicrotask(() => callback(error, stdout, stderr));
    return { pid: 900000 };
  }) as unknown as typeof execFile;
}

describe('resource sample failures', () => {
  beforeEach(() => recordLinesForTesting());
  afterEach(() => resetLogForTesting());

  it('uses an absolute ps path and gives the boot read a longer timeout', async () => {
    const calls: { file: string; timeout: number }[] = [];
    const execute = ((file: string, _args: string[], options: { timeout: number }, callback: (error: null, stdout: string) => void) => {
      calls.push({ file, timeout: options.timeout });
      queueMicrotask(() => callback(null, ''));
      return { pid: 900000 };
    }) as unknown as typeof execFile;
    await readPs(execute, 'darwin');
    await readPs(execute, 'darwin', 15_000);
    expect(calls).toEqual([{ file: '/bin/ps', timeout: 5_000 }, { file: '/bin/ps', timeout: 15_000 }]);
  });

  it('logs subprocess code, signal, killed and scrubbed stderr', async () => {
    const failure = Object.assign(new Error('ps failed'), {
      code: 1, signal: 'SIGTERM', killed: true,
    });
    const stderr = 'cannot read /Users/designer/private/project (permission denied)';
    await readResourceProcesses({
      readPs: () => readPs(psCommand(failure, '', stderr), 'darwin'), viewProcesses: () => [], electronProcesses: () => [],
    }).catch(reportResourceSampleFailure);
    expect(failure).toMatchObject({ stderr });
    const line = peekLinesForTesting().find((entry) => entry.msg === 'resource sample failed');
    expect(line).toMatchObject({ stage: 'process-list', code: 1, signal: 'SIGTERM', killed: true });
    expect(line?.['stderr']).toBe('cannot read <path> (permission denied)');
    expect(String(line?.['stderr'])).not.toContain('/Users/designer/private/project');
  });

  for (const message of ['ps exited with code 1', 'ps exceeded the five-second timeout']) {
    it(`rejects ${message} instead of reporting zero descendants`, async () => {
      const failure = new Error(message);
      await expect(readPs(psCommand(failure), 'darwin')).rejects.toBe(failure);
      await readResourceProcesses({
        readPs: () => readPs(psCommand(failure), 'darwin'),
        viewProcesses: () => [],
        electronProcesses: () => [],
      }).catch(reportResourceSampleFailure);
      expect(peekLinesForTesting().find((line) => line.msg === 'resource sample failed')).toMatchObject({
        stage: 'process-list', reason: message, error_class: 'Error',
      });
    });
  }

  it('starts no process where Onlook reads no process list, and measures Electron’s own instead', async () => {
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const watch = watchChildProcesses();
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' });
    try {
      expect(await readPs()).toEqual([]);
      const sampled = await readResourceProcesses({
        readPs,
        viewProcesses: () => [{ pid: 900001, kind: 'tab' }, { pid: 900002, kind: 'frame', hostPid: 900001 }],
        electronProcesses: () => [
          { pid: process.pid, type: 'Browser', residentKb: 102400, cpuSeconds: 3 },
          { pid: 900001, type: 'Tab', residentKb: 51200, cpuSeconds: 1 },
          { pid: 900002, type: 'Renderer', residentKb: 25600, cpuSeconds: 1 },
        ],
      });
      expect(watch.started).toEqual([]);
      expect(sampled.processList).toBe('unavailable');
      expect(sampled.processes.map((entry) => [entry.processClass, entry.residentKb])).toEqual([
        ['browser', 102400], ['tab', 51200], ['frame', 25600],
      ]);
    } finally {
      Object.defineProperty(process, 'platform', realPlatform);
      watch.restore();
    }
  });

  it('leaves its own ps process out of the reading', async () => {
    expect(await readPs(psCommand(null, '900000 1 10 0:01.00 /bin/ps\n900001 1 20 0:02.00 /bin/node'), 'darwin')).toEqual([
      { pid: 900001, ppid: 1, residentKb: 20, cpuSeconds: 2, exe: 'node' },
    ]);
  });

  for (const stage of ['process-list', 'views', 'electron-metrics'] as const) {
    it(`names the ${stage} stage and the reason instead of only Error`, async () => {
      const fail = (): never => { throw new Error('resource probe unavailable'); };
      try {
        await readResourceProcesses({
          readPs: stage === 'process-list' ? async () => fail() : async () => [],
          viewProcesses: stage === 'views' ? fail : () => [],
          electronProcesses: stage === 'electron-metrics' ? fail : () => [],
        });
        throw new Error('expected the reader to fail');
      } catch (error) {
        reportResourceSampleFailure(error);
      }
      expect(peekLinesForTesting().find((line) => line.msg === 'resource sample failed')).toMatchObject({
        stage,
        error_class: 'Error',
        reason: 'resource probe unavailable',
      });
    });
  }

  it('preserves the process classes needed to distinguish Studio from dev servers', async () => {
    const sample = await readResourceProcesses({
      readPs: async () => [
        { pid: 900001, ppid: process.pid, residentKb: 12, cpuSeconds: 2, exe: 'node' },
      ],
      viewProcesses: () => [{ pid: 900002, kind: 'frame', hostPid: 900003 }],
      electronProcesses: () => [
        { pid: 900002, type: 'Tab', residentKb: 20, cpuSeconds: 3 },
      ],
    });
    expect(sample.processes.map((entry) => entry.processClass)).toEqual(['frame', 'other']);
    expect(sample.views).toHaveLength(1);
    expect(sample.syncMs).toBeGreaterThanOrEqual(0);
  });

});

describe('resource sampling lifecycle', () => {
  let originalRoot: string | undefined;
  let originalKey: string | undefined;
  beforeEach(() => {
    recordLinesForTesting();
    const stateRoot = makeStateRoot({ name: 'sampling-recovery' });
    originalRoot = process.env['STUDIO_STATE_ROOT'];
    originalKey = process.env['STUDIO_POSTHOG_KEY'];
    process.env['STUDIO_STATE_ROOT'] = stateRoot;
    process.env['STUDIO_POSTHOG_KEY'] = 'phc_test';
    resetSettingsCache();
    setAppForTesting({ getPath: () => stateRoot, getVersion: () => '0.0.0-test', getLocale: () => 'en-US', isPackaged: false });
    initTelemetry();
  });
  afterEach(() => {
    resetLogForTesting();
    resetTelemetryForTesting();
    resetSettingsCache();
    setAppForTesting(undefined);
    if (originalRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
    else process.env['STUDIO_STATE_ROOT'] = originalRoot;
    if (originalKey === undefined) delete process.env['STUDIO_POSTHOG_KEY'];
    else process.env['STUDIO_POSTHOG_KEY'] = originalKey;
  });

  interface LoopSpies {
    starts: (() => void)[];
    repeats: (() => void)[];
    ticks: (() => void)[];
    cleared(): number;
    setClock(milliseconds: number): void;
    setStep(milliseconds: number): void;
    tickTo(milliseconds: number, only?: number): void;
    settle(): Promise<void>;
    reports(): Record<string, unknown>[];
  }

  const loopReaders = {
    readPs: async (): Promise<PsRow[]> => [],
    viewProcesses: () => [],
    electronProcesses: () => [{ pid: process.pid, type: 'Browser', residentKb: 1024, cpuSeconds: 0 }],
  };

  async function withLoopSpies(body: (spies: LoopSpies) => Promise<void>): Promise<void> {
    const starts: (() => void)[] = [];
    const repeats: (() => void)[] = [];
    const ticks: (() => void)[] = [];
    const timeout = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
      starts.push(callback);
      return { unref() {} };
    }) as unknown as typeof setTimeout);
    const loopHandles = new Set<unknown>();
    let clearedLoops = 0;
    const interval = spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void, milliseconds: number) => {
      const handle = { unref() {} };
      if (milliseconds === LOOP_SAMPLE_MS) { ticks.push(callback); loopHandles.add(handle); }
      else repeats.push(callback);
      return handle;
    }) as unknown as typeof setInterval);
    const clearRepeat = spyOn(globalThis, 'clearInterval').mockImplementation(((handle: unknown) => {
      if (loopHandles.has(handle)) clearedLoops += 1;
    }) as unknown as typeof clearInterval);
    const display = spyOn(electron.screen, 'getPrimaryDisplay').mockReturnValue({ displayFrequency: 60 } as Electron.Display);
    Object.assign(electron.app, { on: () => electron.app, removeListener: () => electron.app });
    let clockMs = 0;
    let stepMs = 0;
    const clock = spyOn(performance, 'now').mockImplementation(() => {
      clockMs += stepMs;
      return clockMs;
    });
    try {
      await body({
        starts,
        repeats,
        ticks,
        cleared: () => clearedLoops,
        setClock: (milliseconds) => { clockMs = milliseconds; },
        setStep: (milliseconds) => { stepMs = milliseconds; },
        tickTo: (milliseconds, only) => {
          for (let at = clockMs + LOOP_SAMPLE_MS; at <= milliseconds; at += LOOP_SAMPLE_MS) {
            clockMs = at;
            for (const [index, tick] of ticks.entries()) if (only === undefined || only === index) tick();
          }
          clockMs = milliseconds;
        },
        settle: async () => { for (let turn = 0; turn < 12; turn += 1) await Promise.resolve(); },
        reports: () => peekQueueForTesting().filter((event) => event.event === 'app_resources_sampled').map((event) => event.properties),
      });
    } finally {
      stopResourceSampling();
      timeout.mockRestore(); interval.mockRestore(); clearRepeat.mockRestore(); display.mockRestore(); clock.mockRestore();
      Reflect.deleteProperty(electron.app, 'on');
      Reflect.deleteProperty(electron.app, 'removeListener');
    }
  }

  it('samples without a low-power API and recovers without publishing lifetime CPU as one sampling window', async () => {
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
    const display = spyOn(electron.screen, 'getPrimaryDisplay').mockReturnValue({ displayFrequency: 60 } as Electron.Display);
    Object.assign(electron.app, { on: () => electron.app, removeListener: () => electron.app });
    let clockMs = 0;
    const clock = spyOn(performance, 'now').mockImplementation(() => clockMs);
    let reads = 0;
    const settle = async (): Promise<void> => { for (let turn = 0; turn < 12; turn += 1) await Promise.resolve(); };
    let stop: () => void = () => undefined;
    try {
      stop = startResourceSampling({
        readPs: async () => {
          reads += 1;
          if (reads === 1) throw new Error('startup probe failed');
          if (reads === 4) throw new Error('later probe failed');
          return [];
        },
        viewProcesses: () => [],
        electronProcesses: () => [{ pid: process.pid, type: 'Browser', residentKb: 10, cpuSeconds: reads >= 5 ? 102 : 100 }],
      });
      await settle();
      expect(peekLinesForTesting().some((line) => line['reason'] === 'startup probe failed')).toBe(true);
      expect(starts).toHaveLength(1);
      clockMs = 1000;
      starts[0]!();
      await settle();
      expect(peekQueueForTesting().filter((event) => event.event === 'app_resources_sampled')).toHaveLength(0);
      expect(repeats).toHaveLength(1);
      clockMs = 2000;
      repeats[0]!();
      await settle();
      const samples = peekQueueForTesting().filter((event) => event.event === 'app_resources_sampled');
      expect(samples).toHaveLength(1);
      expect(samples[0]?.properties['total_cpu_pct']).toBe(0);
      expect(samples[0]?.properties).not.toHaveProperty('low_power_mode');
      expect(samples[0]?.properties['under_rosetta']).toBe(false);
      expect(typeof samples[0]?.properties['cpu_family']).toBe('string');
      clockMs = 3000;
      repeats[0]!();
      await settle();
      expect(peekQueueForTesting().filter((event) => event.event === 'app_resources_sampled')).toHaveLength(1);
      expect(peekLinesForTesting().some((line) => line['reason'] === 'later probe failed')).toBe(true);
      clockMs = 4000;
      repeats[0]!();
      await settle();
      clockMs = 3_603_000;
      repeats[0]!();
      await settle();
      const recovered = peekQueueForTesting().filter((event) => event.event === 'app_resources_sampled');
      expect(recovered).toHaveLength(2);
      expect(recovered[1]?.properties).toMatchObject({ sample_count: 2, window_ms: 3_601_000, total_cpu_pct_min: 0, total_cpu_pct_max: 100 });
    } finally {
      stop();
      timeout.mockRestore();
      interval.mockRestore();
      display.mockRestore();
      clock.mockRestore();
      Reflect.deleteProperty(electron.app, 'on');
      Reflect.deleteProperty(electron.app, 'removeListener');
    }
  });

  it('resource sampling owns one read, discards stopped results and cannot revive a superseded run', async () => {
    const timers: (() => void)[] = [];
    const timeout = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
      timers.push(callback);
      return { unref() {} };
    }) as unknown as typeof setTimeout);
    const interval = spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void, milliseconds: number) => {
      if (milliseconds === 300_000) timers.push(callback);
      return { unref() {} };
    }) as unknown as typeof setInterval);
    const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(() => undefined);
    const originalOn = Object.getOwnPropertyDescriptor(electron.app, 'on');
    const originalRemove = Object.getOwnPropertyDescriptor(electron.app, 'removeListener');
    const events = new EventEmitter();
    Object.assign(electron.app, { on: events.on.bind(events), removeListener: events.removeListener.bind(events) });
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
      events.emit('before-quit');
      expect(clear).not.toHaveBeenCalled();
      expect(events.listenerCount('before-quit')).toBe(0);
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
      const teardown = createQuitTeardown({ synchronous: [stopResourceSampling], drainChain: [], capMs: 800, onDone: () => undefined });
      teardown.run();
      teardown.run();
      expect(events.listenerCount('before-quit')).toBe(0);
      expect(reports()).toHaveLength(2);
      expect(reports()[1]?.properties).toMatchObject({ sample_count: 1, window_ms: 300_000 });
      expect(clear).toHaveBeenCalledTimes(2);
      stop = startResourceSampling(readers);
      expect(events.listenerCount('before-quit')).toBe(0);
      pending[3]!.resolve([]);
      await settle();
      expect(reports()).toHaveLength(2);
      timers[1]!();
      expect(pending).toHaveLength(5);
      stop();
      expect(events.listenerCount('before-quit')).toBe(0);
      pending[4]!.reject(new Error('cancelled baseline'));
      await settle();
      expect(reports()).toHaveLength(2);
    } finally {
      stop();
      timeout.mockRestore(); interval.mockRestore(); clear.mockRestore(); clock.mockRestore(); display.mockRestore();
      if (originalOn) Object.defineProperty(electron.app, 'on', originalOn);
      else Reflect.deleteProperty(electron.app, 'on');
      if (originalRemove) Object.defineProperty(electron.app, 'removeListener', originalRemove);
      else Reflect.deleteProperty(electron.app, 'removeListener');
    }
  });

  it('measures each reading’s presence and agent time between that reading’s own window boundaries', async () => {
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
    const originalRemove = Object.getOwnPropertyDescriptor(electron.app, 'removeListener');
    const events = new EventEmitter();
    Object.assign(electron.app, { on: events.on.bind(events), removeListener: events.removeListener.bind(events) });
    const display = spyOn(electron.screen, 'getPrimaryDisplay').mockReturnValue({ displayFrequency: 60 } as Electron.Display);
    let now = 0;
    const realNow = performance.now();
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    const onScreen = { focused: false, visible: false, minimized: false };
    const window = Object.assign(new EventEmitter(), {
      isFocused: () => onScreen.focused,
      isVisible: () => onScreen.visible,
      isMinimized: () => onScreen.minimized,
    });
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
      windowPresence.track(window as unknown as PresenceWindow);
      stop = startResourceSampling(readers);
      timers[0]!();
      pending[0]!.resolve([]);
      await settle();

      now = 100_000;
      Object.assign(onScreen, { visible: true, focused: true });
      window.emit('show');
      now = 300_000;
      timers[1]!();
      pending[1]!.resolve([]);
      await settle();
      expect(reports()[0]?.properties).toMatchObject({
        sample_count: 1, window_ms: 300_000, hidden_ms: 0, unfocused_ms: 0, focused_ms: 200_000, agent_busy_ms: 0,
      });

      agentActivity.note(true);
      now = 400_000;
      onScreen.focused = false;
      window.emit('blur');
      now = 450_000;
      agentActivity.note(false);
      now = 500_000;
      onScreen.visible = false;
      window.emit('hide');
      now = 600_000;
      timers[1]!();
      pending[2]!.resolve([]);
      await settle();
      stop();
      expect(reports()[1]?.properties).toMatchObject({
        sample_count: 1, window_ms: 300_000, hidden_ms: 100_000, unfocused_ms: 100_000, focused_ms: 100_000, agent_busy_ms: 150_000,
      });
    } finally {
      stop();
      /** Leave the process-wide clocks opened at a real instant: a phase left open in this test's future would read every later elapsed time as negative (ONL-3793). */
      now = realNow;
      window.emit('closed');
      agentActivity.note(true, realNow);
      agentActivity.note(false, realNow);
      timeout.mockRestore(); interval.mockRestore(); clear.mockRestore(); clock.mockRestore(); display.mockRestore();
      if (originalOn) Object.defineProperty(electron.app, 'on', originalOn);
      else Reflect.deleteProperty(electron.app, 'on');
      if (originalRemove) Object.defineProperty(electron.app, 'removeListener', originalRemove);
      else Reflect.deleteProperty(electron.app, 'removeListener');
    }
  });

  it('restarts resource reports with a fresh baseline after analytics consent is renewed', async () => {
    const starts: (() => void)[] = [];
    const repeats: (() => void)[] = [];
    const timeout = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
      starts.push(callback);
      return { unref() {} };
    }) as unknown as typeof setTimeout);
    const interval = spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void, milliseconds: number) => {
      if (milliseconds === 300_000) repeats.push(callback);
      return { unref() {} };
    }) as unknown as typeof setInterval);
    const display = spyOn(electron.screen, 'getPrimaryDisplay').mockReturnValue({ displayFrequency: 60 } as Electron.Display);
    let now = 0;
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    let reads = 0;
    let cpuSeconds = 100;
    let memory = 10;
    const readers = {
      readPs: async () => { reads += 1; return []; },
      viewProcesses: () => [],
      electronProcesses: () => [{ pid: process.pid, type: 'Browser', residentKb: memory * 1024, cpuSeconds }],
    };
    const settle = async () => { for (let turn = 0; turn < 12; turn += 1) await Promise.resolve(); };
    const unsubscribe = onTelemetryIdentityChanged(() => refreshResourceSampling(readers));
    try {
      refreshResourceSampling(readers);
      await settle();
      now = 60_000;
      cpuSeconds = 101;
      starts.at(-1)!();
      await settle();
      now = 360_000;
      cpuSeconds = 102;
      memory = 999;
      const oldTick = repeats.at(-1)!;
      oldTick();
      await settle();
      expect(reads).toBe(3);
      setAnalyticsEnabled(false);
      refreshTelemetryConsent();
      oldTick();
      await settle();
      expect(reads).toBe(3);
      expect(peekQueueForTesting().filter((event) => event.event === 'app_resources_sampled')).toHaveLength(0);
      now = 400_000;
      cpuSeconds = 900;
      memory = 30;
      setAnalyticsEnabled(true);
      refreshTelemetryConsent();
      await settle();
      oldTick();
      await settle();
      expect(reads).toBe(4);
      now = 460_000;
      cpuSeconds = 901;
      starts.at(-1)!();
      await settle();
      const reports = peekQueueForTesting().filter((event) => event.event === 'app_resources_sampled');
      expect(reads).toBe(5);
      expect(reports).toHaveLength(1);
      expect(reports[0]?.properties).toMatchObject({ sample_count: 1, window_ms: 60_000, browser_mb: 30, browser_mb_min: 30, browser_mb_max: 30, total_cpu_pct: 2 });
    } finally {
      unsubscribe();
      stopResourceSampling();
      timeout.mockRestore(); interval.mockRestore(); display.mockRestore(); clock.mockRestore();
    }
  });

  it('hands each reading Onlook’s own memory, and hands nothing over after it stops', async () => {
    const starts: (() => void)[] = [];
    const repeats: (() => void)[] = [];
    const timeout = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
      starts.push(callback);
      return { unref() {} };
    }) as unknown as typeof setTimeout);
    const interval = spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void, milliseconds: number) => {
      if (milliseconds === 300_000) repeats.push(callback);
      return { unref() {} };
    }) as unknown as typeof setInterval);
    const display = spyOn(electron.screen, 'getPrimaryDisplay').mockReturnValue({ displayFrequency: 60 } as Electron.Display);
    let now = 0;
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    const recorded: { uptimeSeconds: number; appMb?: number }[] = [];
    setResourceReadingRecorder((reading) => recorded.push(reading));
    let residentKb = 100 * 1024;
    let tabKb = 70 * 1024;
    const readers = {
      // A shell started by main is a descendant of Onlook's, not one of Onlook's own processes.
      readPs: async (): Promise<PsRow[]> => [{ pid: 900001, ppid: process.pid, residentKb: 200 * 1024, cpuSeconds: 1, exe: 'bash' }],
      // The renderer is in no view list, so classifying without views would call it `other` and drop it.
      viewProcesses: () => [],
      electronProcesses: () => [
        { pid: process.pid, type: 'Browser', residentKb, cpuSeconds: 1 },
        { pid: 900002, type: 'Tab', residentKb: tabKb, cpuSeconds: 1 },
      ],
    };
    const settle = async () => { for (let turn = 0; turn < 12; turn += 1) await Promise.resolve(); };
    const watch = watchChildProcesses();
    try {
      startResourceSampling(readers);
      await settle();
      expect(recorded).toEqual([]);
      now = 60_000;
      starts.at(-1)!();
      await settle();
      expect(recorded).toHaveLength(1);
      expect(recorded[0]?.appMb).toBe(170);
      expect(recorded[0]?.uptimeSeconds).toBeGreaterThan(0);
      const tick = repeats.at(-1)!;
      residentKb = 0;
      now = 360_000;
      tick();
      await settle();
      expect(recorded).toHaveLength(2);
      expect(recorded[1]?.appMb).toBe(70);
      tabKb = 0;
      now = 660_000;
      tick();
      await settle();
      expect(recorded).toHaveLength(3);
      expect(recorded[2]).not.toHaveProperty('appMb');
      stopResourceSampling();
      now = 960_000;
      tick();
      await settle();
      expect(recorded).toHaveLength(3);
      expect(watch.started).toEqual([]);
    } finally {
      watch.restore();
      setResourceReadingRecorder(undefined);
      stopResourceSampling();
      timeout.mockRestore(); interval.mockRestore(); display.mockRestore(); clock.mockRestore();
    }
  });

  it('watches no loop where analytics consent is off', async () => {
    await withLoopSpies(async (spies) => {
      setAnalyticsEnabled(false);
      refreshTelemetryConsent();
      startResourceSampling(loopReaders);
      await spies.settle();
      expect(spies.ticks).toEqual([]);
      expect(spies.starts).toEqual([]);
    });
  });

  it('accumulates the loop figures between one successful read and the next', async () => {
    await withLoopSpies(async (spies) => {
      startResourceSampling(loopReaders);
      await spies.settle();
      spies.tickTo(60_000);
      spies.starts.at(-1)!();
      await spies.settle();
      const reading = spies.reports()[0];
      expect(reading).toMatchObject({ sample_count: 1, window_ms: 60_000, loop_dropped_samples: 0 });
      expect(Number(reading?.['loop_busy_samples']) + Number(reading?.['loop_idle_samples'])).toBe(60_000 / LOOP_SAMPLE_MS);
      expect(Number(reading?.['loop_busy_lag_ms']) + Number(reading?.['loop_idle_lag_ms'])).toBe(0);
      expect(Number(reading?.['loop_busy_cpu_ms']) + Number(reading?.['loop_idle_cpu_ms'])).toBeGreaterThanOrEqual(0);
    });
  });

  it('sends every loop figure as a whole number and no key a codebase could be recognised by', async () => {
    await withLoopSpies(async (spies) => {
      startResourceSampling(loopReaders);
      await spies.settle();
      spies.tickTo(60_000);
      spies.starts.at(-1)!();
      await spies.settle();
      const reading = spies.reports()[0]!;
      expect(Object.keys(reading)).not.toContain('project_id');
      for (const field of LOOP_READING_FIELDS) {
        expect([field, reading[field]]).toEqual([field, Math.round(Number(reading[field]))]);
      }
    });
  });

  it('covers both intervals where a failed read left the baseline alone', async () => {
    await withLoopSpies(async (spies) => {
      let reads = 0;
      startResourceSampling({
        ...loopReaders,
        readPs: async () => { reads += 1; if (reads === 3) throw new Error('periodic probe failed'); return []; },
      });
      await spies.settle();
      spies.tickTo(60_000);
      spies.starts.at(-1)!();
      await spies.settle();
      expect(spies.reports()).toHaveLength(1);
      spies.tickTo(360_000);
      spies.repeats.at(-1)!();
      await spies.settle();
      expect(spies.reports()).toHaveLength(1);
      spies.tickTo(660_000);
      spies.repeats.at(-1)!();
      await spies.settle();
      stopResourceSampling();
      const reading = spies.reports()[1];
      expect(reading).toMatchObject({ sample_count: 1, window_ms: 600_000, loop_dropped_samples: 0 });
      expect(Number(reading?.['loop_busy_samples']) + Number(reading?.['loop_idle_samples'])).toBe(2 * (300_000 / LOOP_SAMPLE_MS));
    });
  });

  it('covers one interval where a read failed after the loop was emptied', async () => {
    await withLoopSpies(async (spies) => {
      let reads = 0;
      const display = spyOn(electron.screen, 'getPrimaryDisplay').mockImplementation((() => {
        reads += 1;
        if (reads === 2) throw new Error('display read failed');
        return { displayFrequency: 60 } as Electron.Display;
      }) as never);
      try {
        startResourceSampling(loopReaders);
        await spies.settle();
        spies.tickTo(60_000);
        spies.starts.at(-1)!();
        await spies.settle();
        expect(spies.reports()).toHaveLength(1);
        spies.tickTo(360_000);
        spies.repeats.at(-1)!();
        await spies.settle();
        expect(spies.reports()).toHaveLength(1);
        spies.tickTo(660_000);
        spies.repeats.at(-1)!();
        await spies.settle();
        stopResourceSampling();
        const reading = spies.reports()[1];
        expect(reading).toMatchObject({ sample_count: 1, window_ms: 300_000 });
        expect(Number(reading?.['loop_busy_samples']) + Number(reading?.['loop_idle_samples'])).toBe(300_000 / LOOP_SAMPLE_MS);
      } finally {
        display.mockRestore();
      }
    });
  });

  it('drops what the baseline-only read takes, so the next reading starts from that read', async () => {
    await withLoopSpies(async (spies) => {
      const pending: ReturnType<typeof Promise.withResolvers<PsRow[]>>[] = [];
      startResourceSampling({
        ...loopReaders,
        readPs: () => { const read = Promise.withResolvers<PsRow[]>(); pending.push(read); return read.promise; },
      });
      spies.tickTo(10_000);
      pending[0]!.resolve([]);
      await spies.settle();
      spies.tickTo(60_000);
      spies.starts.at(-1)!();
      pending[1]!.resolve([]);
      await spies.settle();
      const reading = spies.reports()[0];
      expect(reading).toMatchObject({ sample_count: 1, window_ms: 50_000 });
      expect(Number(reading?.['loop_busy_samples']) + Number(reading?.['loop_idle_samples'])).toBe(50_000 / LOOP_SAMPLE_MS);
    });
  });

  it('discards the reading and stops the loop watch where consent is withdrawn mid-read', async () => {
    await withLoopSpies(async (spies) => {
      const pending: ReturnType<typeof Promise.withResolvers<PsRow[]>>[] = [];
      startResourceSampling({
        ...loopReaders,
        readPs: () => { const read = Promise.withResolvers<PsRow[]>(); pending.push(read); return read.promise; },
      });
      pending[0]!.resolve([]);
      await spies.settle();
      spies.tickTo(60_000);
      spies.starts.at(-1)!();
      setAnalyticsEnabled(false);
      refreshTelemetryConsent();
      pending[1]!.resolve([]);
      await spies.settle();
      expect(spies.reports()).toEqual([]);
      expect(spies.cleared()).toBe(1);
      spies.tickTo(120_000);
      expect(spies.ticks).toHaveLength(1);
    });
  });

  it('watches from zero again after consent is withdrawn and renewed', async () => {
    await withLoopSpies(async (spies) => {
      const unsubscribe = onTelemetryIdentityChanged(() => refreshResourceSampling(loopReaders));
      try {
        refreshResourceSampling(loopReaders);
        await spies.settle();
        spies.tickTo(10_000);
        expect(spies.ticks).toHaveLength(1);
        setAnalyticsEnabled(false);
        refreshTelemetryConsent();
        setAnalyticsEnabled(true);
        refreshTelemetryConsent();
        await spies.settle();
        expect(spies.ticks).toHaveLength(2);
        spies.tickTo(15_000);
        spies.setClock(70_000);
        spies.starts.at(-1)!();
        await spies.settle();
        const reading = spies.reports()[0];
        expect(reading).toMatchObject({ sample_count: 1, window_ms: 60_000, loop_dropped_samples: 0 });
        expect(Number(reading?.['loop_busy_samples']) + Number(reading?.['loop_idle_samples'])).toBe(5_000 / LOOP_SAMPLE_MS);
      } finally {
        unsubscribe();
      }
    });
  });

  it('watches one loop while a sampling run is already live', async () => {
    await withLoopSpies(async (spies) => {
      const stop = startResourceSampling(loopReaders);
      expect(startResourceSampling(loopReaders)).toBe(stop);
      await spies.settle();
      expect(spies.ticks).toHaveLength(1);
    });
  });

  it('leaves a superseded run’s loop tick out of the live run’s reading', async () => {
    await withLoopSpies(async (spies) => {
      startResourceSampling(loopReaders);
      await spies.settle();
      stopResourceSampling();
      startResourceSampling(loopReaders);
      await spies.settle();
      expect(spies.ticks).toHaveLength(2);
      spies.tickTo(60_000, 0);
      spies.starts.at(-1)!();
      await spies.settle();
      expect(spies.reports()[0]).toMatchObject({
        sample_count: 1, window_ms: 60_000, loop_busy_samples: 0, loop_idle_samples: 0, loop_dropped_samples: 0,
      });
    });
  });

  it('stops the loop watch on quit teardown, and runs teardown twice without throwing', async () => {
    await withLoopSpies(async (spies) => {
      startResourceSampling(loopReaders);
      await spies.settle();
      const teardown = createQuitTeardown({ synchronous: [stopResourceSampling], drainChain: [], capMs: 800, onDone: () => undefined });
      teardown.run();
      teardown.run();
      expect(spies.cleared()).toBe(1);
      spies.tickTo(60_000);
      expect(spies.ticks).toHaveLength(1);
    });
  });

  it('counts the loop read inside the reading’s own instrument_ms', async () => {
    await withLoopSpies(async (spies) => {
      startResourceSampling(loopReaders);
      await spies.settle();
      spies.setClock(60_000);
      spies.setStep(1);
      spies.starts.at(-1)!();
      await spies.settle();
      expect(spies.reports()[0]?.['instrument_ms']).toBe(3);
    });
  });
});
