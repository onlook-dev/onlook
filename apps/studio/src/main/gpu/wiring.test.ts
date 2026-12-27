import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it } from 'bun:test';
import type { AppLike } from '../telemetry/index.js';

const { flush, initTelemetry, peekQueueForTesting, resetTelemetryForTesting, setAppForTesting } = await import('../telemetry/index.js');
const { cancelGpuRecovery, noteGpuCrash, noteTabRecoveryExhausted, resetGpuRecoveryForTesting, startLaunchAcceleration } = await import('./index.js');

const made: string[] = [];
const ENV_KEYS = ['STUDIO_STATE_ROOT', 'STUDIO_POSTHOG_KEY', 'STUDIO_TELEMETRY', 'AGENT_HEADLESS'] as const;
const originalEnv = new Map<string, string | undefined>(ENV_KEYS.map((key) => [key, process.env[key]]));
const realFetch = globalThis.fetch;
const postedEvents: Array<{ event: string; properties: Record<string, unknown> }> = [];

/** `captureDurable` drains the queue as it writes, so the report is in the POST rather than in the queue. */
const recoveryReports = () => [...postedEvents, ...peekQueueForTesting()].filter(({ event }) => event === 'gpu_recovery');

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

beforeEach(() => {
  resetTelemetryForTesting();
  resetGpuRecoveryForTesting();
  for (const key of ENV_KEYS) delete process.env[key];
  process.env['STUDIO_STATE_ROOT'] = makeRoot('state');
  process.env['STUDIO_POSTHOG_KEY'] = 'phc_test';
  setAppForTesting({ getPath: () => makeRoot('userdata'), getVersion: () => '2.5.3', getLocale: () => 'en-US', isPackaged: false } satisfies AppLike);
  postedEvents.length = 0;
  globalThis.fetch = ((_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as { batch: typeof postedEvents };
    postedEvents.push(...body.batch);
    return Promise.resolve(new Response('{"status":1}'));
  }) as unknown as typeof fetch;
  initTelemetry();
});

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  resetTelemetryForTesting();
  resetGpuRecoveryForTesting();
  setAppForTesting(undefined);
  globalThis.fetch = realFetch;
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const recordPath = (): string => join(process.env['STUDIO_STATE_ROOT']!, 'gpu-acceleration');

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
  await flush();

  // Written before the relaunch is armed, and in that order: the next launch must read it back.
  expect(JSON.parse(readFileSync(recordPath(), 'utf8')) as unknown).toMatchObject({ data: { mode: 'software', appVersion: '2.5.3' } });
  expect(first.calls).toEqual(['relaunch', 'quit']);
  expect(recoveryReports().map(({ properties }) => [properties['outcome'], properties['trigger'], properties['gpu_crashes']]))
    .toEqual([['relaunching_without_acceleration', 'gpu_crash_repeated', 2]]);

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
  await flush();
  await Promise.resolve();
  expect(calls).toEqual([]);
});

it('reads no record and never escalates where the GPU process is not the problem', async () => {
  const { app, calls } = fakeApp();
  expect(startLaunchAcceleration(app)).toBe('hardware');
  noteGpuCrash();
  noteGpuCrash();
  noteTabRecoveryExhausted(true);
  await flush();
  expect(calls).toEqual([]);
  expect(() => readFileSync(recordPath())).toThrow();
  // The launch still says what it saw, on every platform.
  expect(recoveryReports().map(({ properties }) => properties['outcome'])).toEqual(['dead_end']);
});

it('starts on hardware acceleration when the app cannot decide', () => {
  asWindows();
  const { app, calls } = fakeApp();
  const broken = { ...app, getVersion: () => { throw new Error('no version'); } } as typeof app;
  expect(startLaunchAcceleration(broken)).toBe('hardware');
  expect(calls).toEqual([]);
});
