import { EventEmitter } from 'node:events';
import { afterEach, expect, it, jest } from 'bun:test';
import { observeTabHealth } from '../tabs/observe-health.js';
import type { TabHealth } from '../tabs/health.js';
import { TabViewLifecycle } from '../tabs/view-lifecycle.js';
import { installProcessCrashHooks, resetProcessCrashHooksForTesting } from '../errors/processes.js';
import { createGpuRecovery, type EscalationTrigger } from './recovery.js';

/** STATUS_BREAKPOINT, the code Chromium's GPU process stops itself with when a driver fails its own check. */
const GPU_EXIT_CODE = -2147483645;

afterEach(() => {
  jest.useRealTimers();
  resetProcessCrashHooksForTesting();
});

/**
 * The launch as `main/index.ts` and `main/tabs/view-pool.ts` wire it: Chromium's own crash hooks, the Tab's view
 * lifecycle and this launch's GPU recovery, with only the window and the renderer processes stood in for.
 * What each crash reports to analytics is `main/errors/index.test.ts`; this is what the launch does about it.
 */
function launch(options: { canEscalate?: boolean } = {}) {
  resetProcessCrashHooksForTesting();
  const target = new EventEmitter();
  const relaunches: Array<{ trigger: EscalationTrigger; gpuCrashes: number }> = [];
  const deadEnds: Array<{ gpuCrashes: number }> = [];
  const renderers = new Map<number, EventEmitter>();
  let owner = 99;
  let health: TabHealth | undefined;

  const recovery = createGpuRecovery(options.canEscalate ?? true, {
    rememberSoftware: () => true,
    relaunch: (detail) => relaunches.push(detail),
    deadEnd: (detail) => deadEnds.push(detail),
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
    deadEnds,
    health: () => health,
    openTab(): void {
      watch(owner);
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

it('reloads the tab once when the GPU stops itself before the first paint', () => {
  jest.useFakeTimers();
  const app = launch();
  app.openTab();
  app.gpuCrashes();
  app.rendererCrashes();

  expect(app.lifecycle.state.phase).toBe('retrying');
  expect(app.recovery.phase).toBe('watching');
  expect(app.recovery.gpuCrashes).toBe(1);
  // Nothing has given up yet, so nothing is claimed yet.
  expect(app.relaunches).toEqual([]);
  expect(app.deadEnds).toEqual([]);

  jest.advanceTimersByTime(500);
  expect(app.lifecycle.state.phase).toBe('creating');
});

it('relaunches without hardware acceleration when the GPU stops itself again on the same launch', () => {
  jest.useFakeTimers();
  const app = launch();
  app.openTab();
  app.gpuCrashes();
  app.rendererCrashes();
  jest.advanceTimersByTime(500);

  app.gpuCrashes();
  expect(app.recovery.phase).toBe('escalating');
  expect(app.relaunches).toEqual([{ trigger: 'gpu_crash_repeated', gpuCrashes: 2 }]);
  expect(app.deadEnds).toEqual([]);
});

it('relaunches without hardware acceleration when the tab runs out of reloads after a GPU crash', () => {
  jest.useFakeTimers();
  const app = launch();
  app.openTab();
  app.gpuCrashes();
  // The shape the reports take: one GPU crash, then the Tab's renderer gone for each attempt.
  app.rendererCrashes();
  jest.advanceTimersByTime(500);
  app.rendererCrashes();
  jest.advanceTimersByTime(1500);
  app.rendererCrashes();

  expect(app.lifecycle.state.phase).toBe('failed');
  expect(app.recovery.phase).toBe('escalating');
  expect(app.relaunches).toEqual([{ trigger: 'tab_recovery_exhausted', gpuCrashes: 1 }]);
});

it('ends on the dead end once the relaunch is spent, and says so', () => {
  jest.useFakeTimers();
  const app = launch({ canEscalate: false });
  app.openTab();
  app.gpuCrashes();
  app.rendererCrashes();
  jest.advanceTimersByTime(500);
  app.rendererCrashes();
  jest.advanceTimersByTime(1500);
  app.rendererCrashes();

  expect(app.relaunches).toEqual([]);
  expect(app.health()).toBe('gone');
  // Last resort, but still reached, and the launch says what it was.
  expect(app.deadEnds).toEqual([{ gpuCrashes: 1 }]);
});

it('does not relaunch when a Tab that already came up loses its renderer', () => {
  jest.useFakeTimers();
  const app = launch();
  app.openTab();
  app.ready();
  expect(app.lifecycle.state.phase).toBe('live');

  app.gpuCrashes();
  app.rendererCrashes();

  // A live renderer is never reloaded, so one GPU crash cost the Tab no reload and is not "the GPU crashed again".
  expect(app.lifecycle.state.phase).toBe('failed');
  expect(app.relaunches).toEqual([]);
  expect(app.deadEnds).toEqual([{ gpuCrashes: 1 }]);
});

it('leaves a launch that painted alone when the GPU stops itself later', () => {
  jest.useFakeTimers();
  const app = launch();
  app.openTab();
  app.ready();

  app.gpuCrashes();
  app.gpuCrashes();
  app.rendererCrashes();
  jest.advanceTimersByTime(500);

  expect(app.relaunches).toEqual([]);
  expect(app.recovery.phase).toBe('settled');
  expect(app.recovery.gpuCrashes).toBe(2);
});
