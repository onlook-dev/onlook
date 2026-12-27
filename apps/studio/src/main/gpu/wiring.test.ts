import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import * as telemetry from '../telemetry/index.js';
import { cancelGpuRecovery, noteGpuCrash, noteTabRecoveryExhausted, resetGpuRecoveryForTesting, startLaunchAcceleration } from './index.js';

const made: string[] = [];
const ENV_KEYS = ['STUDIO_STATE_ROOT', 'AGENT_HEADLESS'] as const;
const originalEnv = new Map<string, string | undefined>(ENV_KEYS.map((key) => [key, process.env[key]]));
const spies: { mockRestore(): void }[] = [];
let reports: Parameters<typeof telemetry.captureDurable>[];

function makeRoot(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `studio-gpu-wiring-${name}-`));
  made.push(root);
  return root;
}

/** Electron's `app`, down to what this module asks of it. */
function fakeApp(version = '2.5.3') {
  const calls: string[] = [];
  return {
    calls,
    app: {
      getVersion: () => version,
      disableHardwareAcceleration: () => { calls.push('disable'); },
      relaunch: () => { calls.push('relaunch'); },
      quit: () => { calls.push('quit'); },
    } as unknown as Parameters<typeof startLaunchAcceleration>[0],
  };
}

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const asWindows = (): void => { Object.defineProperty(process, 'platform', { ...platform, value: 'win32' }); };
const recordPath = (): string => join(process.env['STUDIO_STATE_ROOT']!, 'gpu-acceleration');

/** The relaunch sits behind a promise race, so it lands a few microtasks after the last crash. */
const settle = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

beforeEach(() => {
  resetGpuRecoveryForTesting();
  for (const key of ENV_KEYS) delete process.env[key];
  process.env['STUDIO_STATE_ROOT'] = makeRoot('state');
  reports = [];
  spies.push(spyOn(telemetry, 'captureDurable').mockImplementation((...call) => {
    reports.push(call);
    return Promise.resolve('queued');
  }));
});

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  Object.defineProperty(process, 'platform', platform);
  resetGpuRecoveryForTesting();
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

it('starts a first launch on hardware acceleration and writes nothing', () => {
  asWindows();
  const { app, calls } = fakeApp();
  expect(startLaunchAcceleration(app)).toBe('hardware');
  expect(calls).toEqual([]);
  expect(() => readFileSync(recordPath())).toThrow();
});

it('turns hardware acceleration off, relaunches, and starts the next launch without it', async () => {
  asWindows();
  const first = fakeApp();
  startLaunchAcceleration(first.app);
  noteGpuCrash();
  noteGpuCrash();
  await settle();

  // Written before the relaunch is armed, and in that order: the next launch must read it back.
  expect(JSON.parse(readFileSync(recordPath(), 'utf8')) as unknown).toMatchObject({ data: { mode: 'software', appVersion: '2.5.3' } });
  expect(first.calls).toEqual(['relaunch', 'quit']);
  expect(reports).toEqual([['gpu_recovery', { outcome: 'relaunching_without_acceleration', trigger: 'gpu_crash_repeated', gpu_crashes: 2 }]]);

  resetGpuRecoveryForTesting();
  const second = fakeApp();
  expect(startLaunchAcceleration(second.app)).toBe('software');
  expect(second.calls).toEqual(['disable']);

  // And it cannot escalate again, however badly that launch goes.
  noteGpuCrash();
  noteGpuCrash();
  noteTabRecoveryExhausted(true);
  expect(second.calls).toEqual(['disable']);
});

it('does not relaunch a quit the person asked for while the report was in flight', async () => {
  asWindows();
  const { app, calls } = fakeApp();
  startLaunchAcceleration(app);
  noteGpuCrash();
  noteGpuCrash();
  cancelGpuRecovery();
  await settle();
  expect(calls).toEqual([]);
});

it('relaunches even when the report cannot be delivered', async () => {
  asWindows();
  spies.push(spyOn(telemetry, 'captureDurable').mockImplementation(() => Promise.reject(new Error('no telemetry'))));
  const { app, calls } = fakeApp();
  startLaunchAcceleration(app);
  noteGpuCrash();
  noteGpuCrash();
  await settle();
  expect(calls).toEqual(['relaunch', 'quit']);
});

it('reads no record and never escalates where the GPU process is not the problem', async () => {
  const { app, calls } = fakeApp();
  expect(startLaunchAcceleration(app)).toBe('hardware');
  noteGpuCrash();
  noteGpuCrash();
  noteTabRecoveryExhausted(true);
  await settle();
  expect(calls).toEqual([]);
  expect(() => readFileSync(recordPath())).toThrow();
  // The launch still says what it saw, on every platform.
  expect(reports).toEqual([['gpu_recovery', { outcome: 'dead_end', gpu_crashes: 2 }]]);
});

it('starts on hardware acceleration when the app cannot decide', () => {
  asWindows();
  const { app, calls } = fakeApp();
  const broken = { ...app, getVersion: () => { throw new Error('no version'); } } as typeof app;
  expect(startLaunchAcceleration(broken)).toBe('hardware');
  expect(calls).toEqual([]);
});
