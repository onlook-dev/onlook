import { describe, expect, it } from 'bun:test';
import { createGpuRecovery, type EscalationTrigger } from './recovery.js';

function harness(options: { canEscalate?: boolean; canRemember?: boolean } = {}) {
  const relaunches: Array<{ trigger: EscalationTrigger; gpuCrashes: number }> = [];
  const deadEnds: Array<{ gpuCrashes: number }> = [];
  let remembered = 0;
  const recovery = createGpuRecovery(options.canEscalate ?? true, {
    rememberSoftware: () => {
      remembered += 1;
      return options.canRemember ?? true;
    },
    relaunch: (detail) => relaunches.push(detail),
    deadEnd: (detail) => deadEnds.push(detail),
  });
  return { recovery, relaunches, deadEnds, remembers: () => remembered };
}

it('reloads on the first GPU crash and relaunches without acceleration on the second', () => {
  const { recovery, relaunches, deadEnds } = harness();
  recovery.gpuCrashed();
  expect(recovery.phase).toBe('watching');
  expect(relaunches).toEqual([]);
  recovery.gpuCrashed();
  expect(recovery.phase).toBe('escalating');
  expect(relaunches).toEqual([{ trigger: 'gpu_crash_repeated', gpuCrashes: 2 }]);
  expect(deadEnds).toEqual([]);
});

it('relaunches when a Tab that reloaded after a GPU crash runs out of reloads', () => {
  const { recovery, relaunches } = harness();
  recovery.gpuCrashed();
  recovery.tabRecoveryExhausted(true);
  expect(recovery.phase).toBe('escalating');
  expect(relaunches).toEqual([{ trigger: 'tab_recovery_exhausted', gpuCrashes: 1 }]);
});

it('does not relaunch on one GPU crash that cost the Tab no reload', () => {
  const { recovery, relaunches, deadEnds, remembers } = harness();
  recovery.gpuCrashed();
  // A renderer already live goes straight to `failed` with no reload attempted: one crash is not "the GPU crashed again".
  recovery.tabRecoveryExhausted(false);
  expect(relaunches).toEqual([]);
  expect(remembers()).toBe(0);
  expect(deadEnds).toEqual([{ gpuCrashes: 1 }]);
});

it('says nothing about a Tab that gave up with no GPU crash, and keeps watching', () => {
  const { recovery, relaunches, deadEnds } = harness();
  recovery.tabRecoveryExhausted(true);
  // Not latched: a restored Tab failing for its own reasons must not disarm the launch's answer to a later GPU crash.
  expect(recovery.phase).toBe('watching');
  expect(deadEnds).toEqual([]);
  recovery.gpuCrashed();
  recovery.gpuCrashed();
  expect(recovery.phase).toBe('escalating');
  expect(relaunches).toEqual([{ trigger: 'gpu_crash_repeated', gpuCrashes: 2 }]);
});

describe('a launch that painted', () => {
  it('never relaunches, however often the GPU stops afterwards', () => {
    const { recovery, relaunches, deadEnds } = harness();
    recovery.launchPainted();
    recovery.gpuCrashed();
    recovery.gpuCrashed();
    expect(recovery.phase).toBe('settled');
    expect(relaunches).toEqual([]);
    recovery.tabRecoveryExhausted(true);
    expect(deadEnds).toEqual([{ gpuCrashes: 2 }]);
  });

  it('is what the first paint means, not what the boot gate timing out means', () => {
    const { recovery, relaunches } = harness();
    recovery.gpuCrashed();
    // The gate's 4 s timeout can land mid-ladder; only a Tab that actually came up settles the launch.
    recovery.tabRecoveryExhausted(true);
    expect(relaunches).toEqual([{ trigger: 'tab_recovery_exhausted', gpuCrashes: 1 }]);
  });
});

describe('the relaunch loop stays closed', () => {
  it('keeps the dead end when this machine already runs without acceleration', () => {
    const { recovery, relaunches, deadEnds, remembers } = harness({ canEscalate: false });
    recovery.gpuCrashed();
    recovery.gpuCrashed();
    expect(relaunches).toEqual([]);
    expect(remembers()).toBe(0);
    // Nothing is claimed yet: the Tab may still come up, so only its own dead end reports one.
    expect(deadEnds).toEqual([]);
    recovery.tabRecoveryExhausted(true);
    expect(deadEnds).toEqual([{ gpuCrashes: 2 }]);
  });

  it('keeps the dead end when the decision cannot be written down, and stops trying', () => {
    const { recovery, relaunches, deadEnds, remembers } = harness({ canRemember: false });
    recovery.gpuCrashed();
    recovery.gpuCrashed();
    expect(relaunches).toEqual([]);
    expect(remembers()).toBe(1);
    recovery.gpuCrashed();
    recovery.gpuCrashed();
    // One attempt, not one per crash: an unwritable state root must not be asked again and again.
    expect(remembers()).toBe(1);
    recovery.tabRecoveryExhausted(true);
    expect(relaunches).toEqual([]);
    expect(deadEnds).toEqual([{ gpuCrashes: 4 }]);
  });

  it('relaunches once however many times the GPU keeps stopping', () => {
    const { recovery, relaunches, remembers } = harness();
    for (let crash = 0; crash < 9; crash += 1) recovery.gpuCrashed();
    recovery.tabRecoveryExhausted(true);
    recovery.launchPainted();
    expect(relaunches).toHaveLength(1);
    expect(remembers()).toBe(1);
    expect(recovery.phase).toBe('escalating');
    expect(recovery.gpuCrashes).toBe(2);
  });
});

describe('a torn-down launch', () => {
  it('decides nothing after the window is gone', () => {
    const { recovery, relaunches, deadEnds } = harness();
    recovery.gpuCrashed();
    recovery.launchCancelled();
    expect(recovery.phase).toBe('cancelled');
    recovery.gpuCrashed();
    recovery.tabRecoveryExhausted(true);
    expect(recovery.phase).toBe('cancelled');
    expect(recovery.gpuCrashes).toBe(1);
    expect(relaunches).toEqual([]);
    expect(deadEnds).toEqual([]);
  });

  it('does not take back a relaunch the quit was asked for', () => {
    const { recovery, relaunches } = harness();
    recovery.gpuCrashed();
    recovery.gpuCrashed();
    expect(recovery.phase).toBe('escalating');
    recovery.launchCancelled();
    recovery.launchPainted();
    recovery.tabRecoveryExhausted(true);
    recovery.gpuCrashed();
    expect(recovery.phase).toBe('escalating');
    expect(relaunches).toHaveLength(1);
    expect(recovery.gpuCrashes).toBe(2);
  });
});
