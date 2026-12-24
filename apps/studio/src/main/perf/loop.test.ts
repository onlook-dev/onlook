import { describe, expect, it, spyOn } from 'bun:test';
import { emptyLoopReading, type LoopReading } from '@studio/events';
import { agentActivity } from '../agent-host/agent-busy.js';
import { LOOP_CEILING_MS, LOOP_OVER_MS, LOOP_SAMPLE_MS, createLoopWatch } from './loop.js';

interface Timers {
  ticks: (() => void)[];
  periods: number[];
  unrefed: number[];
  cleared: number[];
  restore(): void;
}

function spyTimers(): Timers {
  const ticks: (() => void)[] = [];
  const periods: number[] = [];
  const unrefed: number[] = [];
  const cleared: number[] = [];
  const interval = spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void, milliseconds: number) => {
    ticks.push(callback);
    periods.push(milliseconds);
    const id = ticks.length;
    return { id, unref: () => { unrefed.push(id); } };
  }) as unknown as typeof setInterval);
  const clear = spyOn(globalThis, 'clearInterval').mockImplementation(((handle: { id: number }) => {
    cleared.push(handle.id);
  }) as unknown as typeof clearInterval);
  return { ticks, periods, unrefed, cleared, restore: () => { interval.mockRestore(); clear.mockRestore(); } };
}

interface Watcher {
  id: number;
  tick(atMs: number, cpuMs?: number): void;
  take(): LoopReading;
  stop(): void;
}

function watcher(timers: Timers, overrides: { streaming?: () => boolean } = {}): Watcher {
  let nowMs = 0;
  let spentMs = 0;
  const index = timers.ticks.length;
  const watch = createLoopWatch({ now: () => nowMs, cpuMs: () => spentMs, ...overrides });
  const fire = timers.ticks[index]!;
  return {
    id: index + 1,
    tick(atMs, cpuMs) {
      nowMs = atMs;
      if (cpuMs !== undefined) spentMs = cpuMs;
      fire();
    },
    take: () => watch.take(),
    stop: () => watch.stop(),
  };
}

describe('main loop watch', () => {
  it('records a sample with no lateness for a tick one period after the anchor', () => {
    const timers = spyTimers();
    try {
      const watch = watcher(timers, { streaming: () => true });
      watch.tick(LOOP_SAMPLE_MS);
      expect(watch.take()).toMatchObject({
        loop_busy_samples: 1, loop_busy_lag_ms: 0, loop_busy_over_100: 0,
        loop_idle_samples: 0, loop_dropped_samples: 0,
      });
    } finally {
      timers.restore();
    }
  });

  it('counts 150 ms of lateness and an over-100 sample for a tick 400 ms after the anchor', () => {
    const timers = spyTimers();
    try {
      const watch = watcher(timers, { streaming: () => false });
      watch.tick(400);
      expect(watch.take()).toMatchObject({
        loop_idle_samples: 1, loop_idle_lag_ms: 150, loop_idle_over_100: 1,
        loop_busy_lag_ms: 0, loop_dropped_samples: 0,
      });
    } finally {
      timers.restore();
    }
  });

  it('leaves the over-100 count alone at 90 ms of lateness and bumps it at exactly 100 ms', () => {
    const timers = spyTimers();
    try {
      const watch = watcher(timers, { streaming: () => false });
      watch.tick(340);
      expect(watch.take()).toMatchObject({ loop_idle_samples: 1, loop_idle_lag_ms: 90, loop_idle_over_100: 0 });
      watch.tick(340 + LOOP_SAMPLE_MS + LOOP_OVER_MS);
      expect(watch.take()).toMatchObject({ loop_idle_samples: 1, loop_idle_lag_ms: LOOP_OVER_MS, loop_idle_over_100: 1 });
    } finally {
      timers.restore();
    }
  });

  it('charges a processor delta to the bucket the second tick chose and sums both buckets to the counter’s advance', () => {
    const timers = spyTimers();
    try {
      const session = { streaming: false };
      const watch = watcher(timers, { streaming: () => session.streaming });
      watch.tick(250, 30);
      session.streaming = true;
      watch.tick(500, 100);
      const reading = watch.take();
      expect(reading).toMatchObject({ loop_idle_cpu_ms: 30, loop_busy_cpu_ms: 70 });
      expect(reading.loop_busy_cpu_ms + reading.loop_idle_cpu_ms).toBe(100);
    } finally {
      timers.restore();
    }
  });

  it('puts a streaming tick in the busy bucket and a quiet one in the idle bucket', () => {
    const timers = spyTimers();
    try {
      const busy = watcher(timers, { streaming: () => true });
      busy.tick(250, 5);
      expect(busy.take()).toMatchObject({
        loop_busy_samples: 1, loop_busy_cpu_ms: 5,
        loop_idle_samples: 0, loop_idle_cpu_ms: 0, loop_idle_lag_ms: 0, loop_idle_over_100: 0,
      });
      const quiet = watcher(timers, { streaming: () => false });
      quiet.tick(250, 5);
      expect(quiet.take()).toMatchObject({
        loop_idle_samples: 1, loop_idle_cpu_ms: 5,
        loop_busy_samples: 0, loop_busy_cpu_ms: 0, loop_busy_lag_ms: 0, loop_busy_over_100: 0,
      });
    } finally {
      timers.restore();
    }
  });

  it('splits samples between buckets when the reader flips between ticks', () => {
    const timers = spyTimers();
    try {
      const session = { streaming: false };
      const watch = watcher(timers, { streaming: () => session.streaming });
      watch.tick(250);
      session.streaming = true;
      watch.tick(500);
      session.streaming = false;
      watch.tick(750);
      expect(watch.take()).toMatchObject({ loop_idle_samples: 2, loop_busy_samples: 1, loop_dropped_samples: 0 });
    } finally {
      timers.restore();
    }
  });

  it('discards a tick 45 000 ms after the anchor and measures the next from the re-anchored clock and counter', () => {
    const timers = spyTimers();
    try {
      const watch = watcher(timers, { streaming: () => false });
      watch.tick(45_000, 5_000);
      watch.tick(45_000 + LOOP_SAMPLE_MS, 5_010);
      expect(watch.take()).toMatchObject({
        loop_dropped_samples: 1, loop_dropped_cpu_ms: 5_000,
        loop_idle_samples: 1, loop_idle_lag_ms: 0, loop_idle_cpu_ms: 10, loop_idle_over_100: 0,
        loop_busy_samples: 0, loop_busy_cpu_ms: 0, loop_busy_lag_ms: 0,
      });
    } finally {
      timers.restore();
    }
  });

  it('discards a tick exactly at the ceiling and records one a millisecond below it', () => {
    const timers = spyTimers();
    try {
      const watch = watcher(timers, { streaming: () => false });
      const atCeiling = LOOP_SAMPLE_MS + LOOP_CEILING_MS;
      watch.tick(atCeiling);
      watch.tick(atCeiling + LOOP_SAMPLE_MS + LOOP_CEILING_MS - 1);
      expect(watch.take()).toMatchObject({
        loop_dropped_samples: 1,
        loop_idle_samples: 1, loop_idle_lag_ms: LOOP_CEILING_MS - 1, loop_idle_over_100: 1,
      });
    } finally {
      timers.restore();
    }
  });

  it('keeps a discarded interval’s processor time, so the three buckets sum to the counter’s advance', () => {
    const timers = spyTimers();
    try {
      const watch = watcher(timers, { streaming: () => true });
      watch.tick(LOOP_SAMPLE_MS, 40);
      watch.tick(LOOP_SAMPLE_MS + 45_000, 5_040);
      watch.tick(LOOP_SAMPLE_MS + 45_000 + LOOP_SAMPLE_MS, 5_050);
      const reading = watch.take();
      expect(reading).toMatchObject({ loop_dropped_samples: 1, loop_dropped_cpu_ms: 5_000, loop_busy_cpu_ms: 50 });
      expect(reading.loop_busy_cpu_ms + reading.loop_idle_cpu_ms + reading.loop_dropped_cpu_ms).toBe(5_050);
    } finally {
      timers.restore();
    }
  });

  it('charges no processor time to a discarded sample the machine slept through', () => {
    const timers = spyTimers();
    try {
      const watch = watcher(timers, { streaming: () => false });
      watch.tick(8 * 60 * 60_000, 0);
      expect(watch.take()).toMatchObject({ loop_dropped_samples: 1, loop_dropped_cpu_ms: 0 });
    } finally {
      timers.restore();
    }
  });

  it('zeroes the accumulation on take, so a second take with no tick between them reads zeros', () => {
    const timers = spyTimers();
    try {
      const watch = watcher(timers, { streaming: () => false });
      watch.tick(400, 12);
      expect(watch.take()).toMatchObject({ loop_idle_samples: 1, loop_idle_lag_ms: 150, loop_idle_cpu_ms: 12 });
      expect(watch.take()).toEqual(emptyLoopReading());
    } finally {
      timers.restore();
    }
  });

  it('reports zero samples, lateness, over-100 and processor time for a state that saw no sample', () => {
    const timers = spyTimers();
    try {
      const watch = watcher(timers, { streaming: () => true });
      expect(watch.take()).toEqual(emptyLoopReading());
    } finally {
      timers.restore();
    }
  });

  it('clears the timer on stop, and a stale tick after it changes nothing however late it is', () => {
    const timers = spyTimers();
    try {
      const watch = watcher(timers, { streaming: () => true });
      watch.stop();
      expect(timers.cleared).toEqual([watch.id]);
      watch.tick(LOOP_SAMPLE_MS, 99);
      watch.tick(100_000, 999);
      expect(watch.take()).toEqual(emptyLoopReading());
    } finally {
      timers.restore();
    }
  });

  it('stops twice without throwing', () => {
    const timers = spyTimers();
    try {
      const watch = watcher(timers);
      watch.stop();
      expect(() => watch.stop()).not.toThrow();
      expect(timers.cleared).toEqual([watch.id]);
    } finally {
      timers.restore();
    }
  });

  it('keeps a stopped instance’s stale tick out of an instance created after it', () => {
    const timers = spyTimers();
    try {
      const first = watcher(timers, { streaming: () => true });
      first.stop();
      const second = watcher(timers, { streaming: () => true });
      first.tick(400, 50);
      second.tick(LOOP_SAMPLE_MS, 5);
      expect(second.take()).toMatchObject({
        loop_busy_samples: 1, loop_busy_lag_ms: 0, loop_busy_cpu_ms: 5, loop_dropped_samples: 0,
      });
    } finally {
      timers.restore();
    }
  });

  it('returns an empty reading rather than undefined from take on a stopped instance', () => {
    const timers = spyTimers();
    try {
      const watch = watcher(timers, { streaming: () => true });
      watch.tick(400, 10);
      watch.stop();
      expect(watch.take()).toEqual(emptyLoopReading());
    } finally {
      timers.restore();
    }
  });

  it('unrefs the handle it creates and repeats at the sample period, so quit does not wait on it', () => {
    const timers = spyTimers();
    try {
      const watch = watcher(timers);
      expect(timers.periods).toEqual([LOOP_SAMPLE_MS]);
      expect(timers.unrefed).toEqual([watch.id]);
    } finally {
      timers.restore();
    }
  });

  it('puts every sample in the idle bucket while no session streams', () => {
    const timers = spyTimers();
    try {
      const watch = watcher(timers);
      agentActivity.note(false);
      watch.tick(400, 7);
      watch.tick(650, 9);
      expect(watch.take()).toMatchObject({
        loop_idle_samples: 2, loop_idle_lag_ms: 150, loop_idle_cpu_ms: 9,
        loop_busy_samples: 0, loop_busy_cpu_ms: 0, loop_busy_lag_ms: 0, loop_busy_over_100: 0,
      });
    } finally {
      agentActivity.note(false);
      timers.restore();
    }
  });

  it('asks the agent host itself which side a tick belongs to, with nothing injected', () => {
    const timers = spyTimers();
    try {
      const watch = watcher(timers, {});
      agentActivity.note(true);
      watch.tick(400, 7);
      agentActivity.note(false);
      watch.tick(650, 9);
      expect(watch.take()).toMatchObject({
        loop_busy_samples: 1, loop_busy_lag_ms: 150, loop_busy_cpu_ms: 7,
        loop_idle_samples: 1, loop_idle_lag_ms: 0, loop_idle_cpu_ms: 2,
      });
    } finally {
      agentActivity.note(false);
      timers.restore();
    }
  });
});
