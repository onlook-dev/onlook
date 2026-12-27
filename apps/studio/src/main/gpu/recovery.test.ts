import { describe, expect, it } from 'bun:test';
import { createGpuRecovery, type EscalationTrigger, type GpuRecoveryPhase } from './recovery.js';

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
  // The tab's own reload answers the first crash; nothing is remembered and nothing relaunches yet.
  expect(recovery.phase).toBe('watching');
  expect(relaunches).toEqual([]);
  recovery.gpuCrashed();
  expect(recovery.phase).toBe('escalating');
  expect(relaunches).toEqual([{ trigger: 'gpu_crash_repeated', gpuCrashes: 2 }]);
  expect(deadEnds).toEqual([]);
});

it('relaunches without acceleration when the tab runs out of reloads after a GPU crash', () => {
  const { recovery, relaunches } = harness();
  recovery.gpuCrashed();
  recovery.tabRecoveryExhausted();
  expect(recovery.phase).toBe('escalating');
  expect(relaunches).toEqual([{ trigger: 'tab_recovery_exhausted', gpuCrashes: 1 }]);
});

it('leaves a tab that ran out of reloads without a GPU crash on the dead end', () => {
  const { recovery, relaunches, deadEnds, remembers } = harness();
  recovery.tabRecoveryExhausted();
  expect(recovery.phase).toBe('exhausted');
  expect(relaunches).toEqual([]);
  // No `gpu_recovery`: an ordinary renderer dead end is already its own event.
  expect(deadEnds).toEqual([]);
  expect(remembers()).toBe(0);
});

it('never relaunches a launch that already filled the screen', () => {
  const { recovery, relaunches, deadEnds } = harness();
  recovery.launchSettled();
  recovery.gpuCrashed();
  recovery.gpuCrashed();
  expect(recovery.phase).toBe('settled');
  expect(relaunches).toEqual([]);
  recovery.tabRecoveryExhausted();
  expect(recovery.phase).toBe('exhausted');
  expect(deadEnds).toEqual([{ gpuCrashes: 2 }]);
});

describe('the relaunch loop stays closed', () => {
  it('keeps the dead end when this machine is already running without acceleration', () => {
    const { recovery, relaunches, deadEnds, remembers } = harness({ canEscalate: false });
    recovery.gpuCrashed();
    recovery.gpuCrashed();
    expect(recovery.phase).toBe('exhausted');
    expect(relaunches).toEqual([]);
    expect(remembers()).toBe(0);
    expect(deadEnds).toEqual([{ gpuCrashes: 2 }]);
  });

  it('keeps the dead end when the decision cannot be written down', () => {
    const { recovery, relaunches, deadEnds, remembers } = harness({ canRemember: false });
    recovery.gpuCrashed();
    recovery.gpuCrashed();
    // Relaunching over a failed write is the crash loop: the next launch would start on hardware and escalate again.
    expect(recovery.phase).toBe('exhausted');
    expect(remembers()).toBe(1);
    expect(relaunches).toEqual([]);
    expect(deadEnds).toEqual([{ gpuCrashes: 2 }]);
  });

  it('relaunches once however many times the GPU keeps stopping', () => {
    const { recovery, relaunches, remembers } = harness();
    for (let crash = 0; crash < 9; crash += 1) recovery.gpuCrashed();
    recovery.tabRecoveryExhausted();
    recovery.launchSettled();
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
    recovery.cancelled();
    expect(recovery.phase).toBe('cancelled');
    recovery.gpuCrashed();
    recovery.tabRecoveryExhausted();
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
    // The escalation's own `app.quit()` runs the teardown, which cancels: the armed relaunch must survive it.
    recovery.cancelled();
    recovery.launchSettled();
    recovery.tabRecoveryExhausted();
    recovery.gpuCrashed();
    expect(recovery.phase).toBe('escalating');
    expect(relaunches).toHaveLength(1);
    expect(recovery.gpuCrashes).toBe(2);
  });
});

it('answers every event in every phase', () => {
  const phases: Record<GpuRecoveryPhase, () => ReturnType<typeof harness>['recovery']> = {
    watching: () => harness().recovery,
    settled: () => {
      const { recovery } = harness();
      recovery.launchSettled();
      return recovery;
    },
    escalating: () => {
      const { recovery } = harness();
      recovery.gpuCrashed();
      recovery.gpuCrashed();
      return recovery;
    },
    exhausted: () => {
      const { recovery } = harness({ canEscalate: false });
      recovery.tabRecoveryExhausted();
      return recovery;
    },
    cancelled: () => {
      const { recovery } = harness();
      recovery.cancelled();
      return recovery;
    },
  };
  const settles: Record<GpuRecoveryPhase, GpuRecoveryPhase> = {
    watching: 'settled', settled: 'settled', escalating: 'escalating', exhausted: 'exhausted', cancelled: 'cancelled',
  };
  const exhausts: Record<GpuRecoveryPhase, GpuRecoveryPhase> = {
    watching: 'exhausted', settled: 'exhausted', escalating: 'escalating', exhausted: 'exhausted', cancelled: 'cancelled',
  };
  const cancels: Record<GpuRecoveryPhase, GpuRecoveryPhase> = {
    watching: 'cancelled', settled: 'cancelled', escalating: 'escalating', exhausted: 'cancelled', cancelled: 'cancelled',
  };
  for (const [name, build] of Object.entries(phases) as Array<[GpuRecoveryPhase, () => ReturnType<typeof harness>['recovery']]>) {
    expect([name, build().phase]).toEqual([name, name]);
    const settled = build();
    settled.launchSettled();
    expect([name, settled.phase]).toEqual([name, settles[name]]);
    const exhausted = build();
    exhausted.tabRecoveryExhausted();
    expect([name, exhausted.phase]).toEqual([name, exhausts[name]]);
    const cancelled = build();
    cancelled.cancelled();
    expect([name, cancelled.phase]).toEqual([name, cancels[name]]);
    // A GPU crash never moves a phase on its own except the second one in `watching`, which the cases above cover.
    const crashed = build();
    const before = crashed.phase;
    crashed.gpuCrashed();
    expect([name, crashed.phase]).toEqual([name, before]);
  }
});
