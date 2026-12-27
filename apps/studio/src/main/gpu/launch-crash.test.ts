import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, jest } from 'bun:test';
import type { AppLike } from '../telemetry/index.js';
import { observeTabHealth } from '../tabs/observe-health.js';
import type { TabHealth } from '../tabs/health.js';
import { TabViewLifecycle } from '../tabs/view-lifecycle.js';
import { createGpuRecovery, type EscalationTrigger } from './recovery.js';

const { capture, flush, initTelemetry, peekQueueForTesting, resetTelemetryForTesting, setAppForTesting } = await import('../telemetry/index.js');
const { resetErrorsForTesting } = await import('../errors/index.js');
const { installProcessCrashHooks, resetProcessCrashHooksForTesting } = await import('../errors/processes.js');

/** STATUS_BREAKPOINT, the code Chromium's GPU process stops itself with when a driver fails its own check. */
const GPU_EXIT_CODE = -2147483645;

const made: string[] = [];
const ENV_KEYS = ['STUDIO_STATE_ROOT', 'STUDIO_POSTHOG_KEY', 'STUDIO_TELEMETRY', 'AGENT_HEADLESS'] as const;
const originalEnv = new Map<string, string | undefined>(ENV_KEYS.map((key) => [key, process.env[key]]));
const realFetch = globalThis.fetch;
const postedEvents: Array<{ event: string; properties: Record<string, unknown> }> = [];

function makeRoot(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `studio-gpu-launch-${name}-`));
  made.push(root);
  return root;
}

const fakeApp = (userData: string): AppLike => ({ getPath: () => userData, getVersion: () => '2.5.3', getLocale: () => 'en-US', isPackaged: false });

beforeEach(() => {
  resetTelemetryForTesting();
  resetErrorsForTesting();
  resetProcessCrashHooksForTesting();
  for (const key of ENV_KEYS) delete process.env[key];
  process.env['STUDIO_STATE_ROOT'] = makeRoot('state');
  process.env['STUDIO_POSTHOG_KEY'] = 'phc_test';
  setAppForTesting(fakeApp(makeRoot('userdata')));
  postedEvents.length = 0;
  globalThis.fetch = ((_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as { batch: typeof postedEvents };
    postedEvents.push(...body.batch);
    return Promise.resolve(new Response('{"status":1}'));
  }) as unknown as typeof fetch;
  initTelemetry();
});

afterEach(() => {
  jest.useRealTimers();
  resetTelemetryForTesting();
  resetErrorsForTesting();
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

const events = (name: string) => [...postedEvents, ...peekQueueForTesting()].filter((event) => event.event === name);

/**
 * The launch as `main/index.ts` and `main/tabs/view-pool.ts` wire it: Chromium's own crash hooks, the tab's view
 * lifecycle and this launch's GPU recovery, with only the window and the renderer processes stood in for.
 */
function launch(options: { canEscalate?: boolean } = {}) {
  const target = new EventEmitter();
  const relaunches: Array<{ trigger: EscalationTrigger; gpuCrashes: number }> = [];
  const renderers = new Map<number, EventEmitter>();
  let owner = 99;
  let health: TabHealth | undefined;

  const recovery = createGpuRecovery(options.canEscalate ?? true, {
    rememberSoftware: () => true,
    relaunch: (detail) => relaunches.push(detail),
    deadEnd: (detail) => {
      capture('gpu_recovery', { outcome: 'dead_end', gpu_crashes: detail.gpuCrashes });
    },
  });

  const lifecycle = new TabViewLifecycle(owner, {
    isCurrent: (id) => id === owner,
    recreate: () => {
      owner += 1;
      watch(owner);
      return owner;
    },
    changed: () => {
      const { phase, attempts } = lifecycle.state;
      health = phase === 'live' ? undefined : 'gone';
      if (phase === 'failed') recovery.tabRecoveryExhausted(attempts > 0);
    },
    report: () => undefined,
  });

  function watch(id: number): EventEmitter {
    const contents = Object.assign(new EventEmitter(), { id, isDestroyed: () => false, getType: () => 'window' });
    observeTabHealth(contents, {
      isLive: () => lifecycle.accepts(id),
      health: () => health,
      setHealth: (next) => { health = next; },
      projectFields: () => ({}),
      rendererGone: (reason, exitCode) => lifecycle.rendererGone(id, reason, exitCode),
    });
    renderers.set(id, contents);
    return contents;
  }

  installProcessCrashHooks(
    target as unknown as Parameters<typeof installProcessCrashHooks>[0],
    (id) => lifecycle.defersStartupCrash(id),
    () => recovery.gpuCrashed(),
  );

  return {
    recovery,
    lifecycle,
    relaunches,
    health: () => health,
    openTab(): void {
      watch(owner);
      capture('tab_created', { method: 'launch', open_count: 1 });
    },
    ready(): void {
      lifecycle.ready(owner);
      if (lifecycle.state.phase === 'live') recovery.launchPainted();
    },
    /** Chromium stops its GPU process: `child-process-gone` first, then every renderer it took with it. */
    gpuCrashes(): void {
      target.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: GPU_EXIT_CODE });
    },
    rendererCrashes(): void {
      const id = owner;
      const details = { reason: 'crashed', exitCode: GPU_EXIT_CODE };
      target.emit('render-process-gone', {}, { id, isDestroyed: () => false, getType: () => 'window' }, details);
      renderers.get(id)?.emit('render-process-gone', {}, details);
    },
  };
}

it('reloads the tab once when the GPU stops itself before the first paint', async () => {
  jest.useFakeTimers();
  const app = launch();
  app.openTab();
  app.gpuCrashes();
  app.rendererCrashes();
  await flush();

  // The crash is on the record either way: what changes is that nothing has given up yet.
  expect(events('process_gone').map(({ properties }) => [properties['process_class'], properties['reason'], properties['exit_code']]))
    .toEqual([['gpu', 'crashed', GPU_EXIT_CODE], ['tab', 'crashed', GPU_EXIT_CODE]]);
  expect(events('tab_view_failed')).toHaveLength(1);
  expect(app.lifecycle.state.phase).toBe('retrying');
  expect(app.recovery.phase).toBe('watching');
  expect(app.relaunches).toEqual([]);
  expect(events('gpu_recovery')).toEqual([]);

  jest.advanceTimersByTime(500);
  expect(app.lifecycle.state.phase).toBe('creating');
});

it('relaunches without hardware acceleration when the GPU stops itself again on the same launch', async () => {
  jest.useFakeTimers();
  const app = launch();
  app.openTab();
  app.gpuCrashes();
  app.rendererCrashes();
  jest.advanceTimersByTime(500);

  app.gpuCrashes();
  await flush();
  expect(app.recovery.phase).toBe('escalating');
  expect(app.relaunches).toEqual([{ trigger: 'gpu_crash_repeated', gpuCrashes: 2 }]);
  expect(events('process_gone')).toHaveLength(3);
});

it('relaunches without hardware acceleration when the tab runs out of reloads after a GPU crash', () => {
  jest.useFakeTimers();
  const app = launch();
  app.openTab();
  app.gpuCrashes();
  // The shape the reports take: one GPU crash, then the tab's renderer gone for each attempt.
  app.rendererCrashes();
  jest.advanceTimersByTime(500);
  app.rendererCrashes();
  jest.advanceTimersByTime(1500);
  app.rendererCrashes();

  expect(app.lifecycle.state.phase).toBe('failed');
  expect(app.recovery.phase).toBe('escalating');
  expect(app.relaunches).toEqual([{ trigger: 'tab_recovery_exhausted', gpuCrashes: 1 }]);
});

it('ends on the dead end once the relaunch is spent, and says so', async () => {
  jest.useFakeTimers();
  const app = launch({ canEscalate: false });
  app.openTab();
  app.gpuCrashes();
  app.rendererCrashes();
  jest.advanceTimersByTime(500);
  app.rendererCrashes();
  jest.advanceTimersByTime(1500);
  app.rendererCrashes();
  await flush();

  expect(app.relaunches).toEqual([]);
  expect(app.health()).toBe('gone');
  // Last resort, but still reached, and the launch says what it was: three GPU crashes and no way to turn acceleration off.
  expect(events('gpu_recovery').map(({ properties }) => [properties['outcome'], properties['gpu_crashes']]))
    .toEqual([['dead_end', 1]]);
});

it('does not relaunch when a Tab that already came up loses its renderer', async () => {
  jest.useFakeTimers();
  const app = launch();
  app.openTab();
  app.ready();
  expect(app.lifecycle.state.phase).toBe('live');

  app.gpuCrashes();
  app.rendererCrashes();
  await flush();

  // A live renderer is never reloaded, so one GPU crash cost the Tab no reload and is not "the GPU crashed again".
  expect(app.lifecycle.state.phase).toBe('failed');
  expect(app.relaunches).toEqual([]);
  expect(events('gpu_recovery').map(({ properties }) => properties['outcome'])).toEqual(['dead_end']);
});

it('leaves a launch that painted alone when the GPU stops itself later', async () => {
  jest.useFakeTimers();
  const app = launch();
  app.openTab();
  app.ready();

  app.gpuCrashes();
  app.gpuCrashes();
  app.rendererCrashes();
  jest.advanceTimersByTime(500);
  await flush();

  expect(app.relaunches).toEqual([]);
  expect(app.recovery.phase).toBe('settled');
  expect(events('process_gone')).toHaveLength(3);
});
