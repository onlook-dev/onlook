import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'bun:test';
import { watchWindowBoot } from './boot.js';
import { createBootRun } from './show-gate.js';

const CHROME = {};
const TAB = {};
const FOREIGN = {};

function fixture({ paint = false, timeoutMs = 10_000 } = {}) {
  const events = new EventEmitter();
  const controller = new AbortController();
  const launch = createBootRun();
  const shows: string[] = [];
  const completions: unknown[] = [];
  const phases: string[] = [];
  const background: number[] = [];
  let clock = 1_000;
  let showCost = 0;
  const subscribe = (name: string, listener: (...args: unknown[]) => void): (() => void) => {
    events.on(name, listener);
    return () => { events.off(name, listener); };
  };
  const start = () => watchWindowBoot(launch, {
    sources: [CHROME, TAB],
    signal: controller.signal,
    startedAt: 1_000,
    timeoutMs,
    now: () => clock,
    onReport: (listener) => subscribe('report', listener),
    onRendererGone: (listener) => subscribe('gone', listener),
    ...(paint ? { onPaint: (listener: () => void) => subscribe('paint', listener) } : {}),
    show: (outcome) => { shows.push(outcome); clock += showCost; },
    afterShow: (run) => { background.push(run.id); },
    completed: (timing) => { completions.push(timing); },
    step: () => {},
    phase: (phase) => { phases.push(phase); },
  });
  return {
    start, events, controller, launch, shows, completions, phases, background,
    at: (value: number) => { clock = value; },
    showCost: (value: number) => { showCost = value; },
    report: (source: unknown) => { events.emit('report', source); },
    paint: () => { events.emit('paint'); },
    gone: () => { events.emit('gone'); },
  };
}

describe('window boot orchestration', () => {
  it('waits for both Tab and chrome and ignores foreign and duplicate reports', async () => {
    const boot = fixture();
    const waiting = boot.start();
    boot.report(FOREIGN);
    boot.report(CHROME);
    boot.report(CHROME);
    expect(boot.shows).toEqual([]);
    boot.at(1_200);
    boot.report(TAB);
    expect(await waiting).toBe('reported');
    boot.report(TAB);
    expect(boot.shows).toEqual(['reported']);
    expect(boot.completions).toEqual([{ boot_outcome: 'reported', window_shown_ms: 200, ui_ready_ms: 200 }]);
    expect(boot.phases).toEqual(['window-shown', 'canvas-ready']);
    expect(boot.events.listenerCount('report')).toBe(0);
    expect(boot.events.listenerCount('gone')).toBe(0);
  });

  for (const paintFirst of [true, false]) {
    it(`waits for compositor paint and uiReady with paint ${paintFirst ? 'first' : 'last'}`, async () => {
      const boot = fixture({ paint: true });
      const waiting = boot.start();
      if (paintFirst) boot.paint();
      boot.report(CHROME);
      if (!paintFirst) {
        boot.report(TAB);
        expect(boot.shows).toEqual([]);
        boot.paint();
      } else {
        expect(boot.shows).toEqual([]);
        boot.report(TAB);
      }
      expect(await waiting).toBe('reported');
      expect(boot.shows).toEqual(['reported']);
      expect(boot.events.listenerCount('paint')).toBe(0);
    });
  }

  it('captures readiness before synchronous show work changes the clock', async () => {
    const boot = fixture();
    boot.at(1_200);
    boot.showCost(300);
    const waiting = boot.start();
    boot.report(CHROME);
    boot.report(TAB);
    await waiting;
    expect(boot.completions).toEqual([{ boot_outcome: 'reported', window_shown_ms: 200, ui_ready_ms: 200 }]);
  });

  it('does not reveal an unpainted BrowserWindow when first paint takes longer than the fallback', async () => {
    const boot = fixture({ paint: true, timeoutMs: 1 });
    const waiting = boot.start();
    boot.report(CHROME);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(boot.shows).toEqual([]);
    boot.paint();
    expect(await waiting).toBe('timeout');
    boot.report(TAB);
    expect(boot.shows).toEqual(['timeout']);
    expect(boot.completions).toHaveLength(1);
  });

  it('reports exact late completion timing without repeating the reveal', async () => {
    const boot = fixture({ timeoutMs: 1 });
    boot.at(5_000);
    expect(await boot.start()).toBe('timeout');
    expect(boot.completions).toEqual([]);
    boot.at(7_500);
    boot.report(CHROME);
    boot.report(TAB);
    expect(boot.shows).toEqual(['timeout']);
    expect(boot.completions).toEqual([{ boot_outcome: 'timeout', window_shown_ms: 4_000, ui_ready_ms: 6_500 }]);
  });

  it('cancels on close before readiness and removes every subscription', async () => {
    const boot = fixture({ paint: true });
    const waiting = boot.start();
    boot.controller.abort();
    boot.paint();
    boot.report(CHROME);
    boot.report(TAB);
    expect(await waiting).toBe('cancelled');
    expect(boot.shows).toEqual([]);
    expect(boot.completions).toEqual([]);
    expect(boot.events.eventNames()).toEqual([]);
  });

  it('ignores late readiness after a timed-out renderer dies', async () => {
    const boot = fixture({ timeoutMs: 1 });
    await boot.start();
    boot.gone();
    boot.report(CHROME);
    boot.report(TAB);
    expect(boot.shows).toEqual(['timeout']);
    expect(boot.completions).toEqual([]);
    expect(boot.phases).toEqual(['timed-out', 'renderer-gone']);
    expect(boot.events.eventNames()).toEqual([]);
  });

  it('ignores cancelled window callbacks while its replacement becomes ready', async () => {
    const launch = createBootRun();
    const completions: unknown[] = [];
    const owners: number[] = [];
    const window = () => {
      const source = {};
      const controller = new AbortController();
      let report = (_source: unknown): void => {};
      const paints: (() => void)[] = [];
      const waiting = watchWindowBoot(launch, {
        sources: [source], signal: controller.signal, startedAt: 0, timeoutMs: 10_000,
        onReport: (listener) => { report = listener; return () => {}; },
        onPaint: (listener) => { paints.push(listener); return () => {}; },
        onRendererGone: () => () => {},
        show: (_outcome, run) => { owners.push(run.id); },
        afterShow: () => {}, step: () => {},
        completed: (timing) => { completions.push(timing); },
      });
      return { controller, waiting, report: () => report(source), paint: () => { for (const listener of paints) listener(); } };
    };
    const original = window();
    original.controller.abort();
    expect(await original.waiting).toBe('cancelled');
    const replacement = window();
    original.report();
    original.paint();
    expect(owners).toEqual([]);
    replacement.report();
    expect(owners).toEqual([]);
    replacement.paint();
    expect(await replacement.waiting).toBe('reported');
    expect(owners).toHaveLength(1);
    expect(owners[0]).not.toBe(launch.id);
    expect(completions).toEqual([]);
    replacement.controller.abort();
  });

  it('reveals on renderer death without claiming a completed boot', async () => {
    const boot = fixture();
    const waiting = boot.start();
    boot.gone();
    boot.report(CHROME);
    boot.report(TAB);
    expect(await waiting).toBe('renderer-gone');
    expect(boot.completions).toEqual([]);
    expect(boot.events.eventNames()).toEqual([]);
  });

  it('does not emit another launch completion when a window is reopened', async () => {
    const boot = fixture();
    const first = boot.start();
    boot.report(CHROME);
    boot.report(TAB);
    await first;
    const reopened = boot.start();
    boot.report(CHROME);
    boot.report(TAB);
    await reopened;
    expect(boot.shows).toEqual(['reported', 'reported']);
    expect(boot.completions).toHaveLength(1);
  });

  it('runs background work on the next turn after revealing, without delaying readiness', async () => {
    const boot = fixture();
    const waiting = boot.start();
    boot.report(CHROME);
    boot.report(TAB);
    await waiting;
    expect(boot.shows).toEqual(['reported']);
    expect(boot.completions).toHaveLength(1);
    expect(boot.background).toEqual([]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(boot.background).toEqual([boot.launch.id]);
  });

  it('does not run window-owned background work after the shown window closes', async () => {
    const boot = fixture();
    const waiting = boot.start();
    boot.report(CHROME);
    boot.report(TAB);
    boot.controller.abort();
    await waiting;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(boot.background).toEqual([]);
  });
});
