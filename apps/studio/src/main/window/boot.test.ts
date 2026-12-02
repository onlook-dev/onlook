import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'bun:test';
import { watchWindowBoot } from './boot.js';
import { createBootRun } from './show-gate.js';
import { observeInteractiveSources } from './interactive.js';

const CHROME = {};
const TAB = {};
const FOREIGN = {};

function fixture({ paint = false, timeoutMs = 10_000, activeSource = () => TAB, afterShow = () => {} } = {}) {
  const events = new EventEmitter();
  const controller = new AbortController();
  const launch = createBootRun();
  const shows: string[] = [];
  const completions: unknown[] = [];
  const phases: string[] = [];
  const background: number[] = [];
  let clock = 1_000;
  let showCost = 0;
  const subscribe = <Arguments extends unknown[]>(name: string, listener: (...args: Arguments) => void): (() => void) => {
    events.on(name, listener);
    return () => { events.off(name, listener); };
  };
  const start = () => watchWindowBoot(launch, {
    sources: [CHROME, TAB],
    activeSource,
    signal: controller.signal,
    startedAt: 1_000,
    timeoutMs,
    now: () => clock,
    onReport: (listener) => subscribe('report', listener),
    onInteractive: (listener) => subscribe('interactive', listener),
    onRendererGone: (listener) => subscribe('gone', listener),
    ...(paint ? { onPaint: (listener: () => void) => subscribe('paint', listener) } : {}),
    show: (outcome) => { shows.push(outcome); clock += showCost; },
    afterShow,
    afterReady: (run) => { background.push(run.id); },
    completed: (timing) => { completions.push(timing); },
    step: () => {},
    phase: (phase) => { phases.push(phase); },
  });
  return {
    start, events, controller, launch, shows, completions, phases, background,
    at: (value: number) => { clock = value; },
    showCost: (value: number) => { showCost = value; },
    report: (source: unknown) => { events.emit('report', source); },
    interactive: (source: unknown = TAB, phase: 'loading' | 'ready' = 'ready') => { events.emit('interactive', source, phase); },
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
    expect(boot.completions).toEqual([]);
    expect(boot.launch.phase).toBe('window-shown');
    boot.interactive(FOREIGN);
    expect(boot.completions).toEqual([]);
    boot.interactive();
    boot.report(TAB);
    boot.interactive();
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
      boot.interactive();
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
    boot.interactive();
    boot.report(CHROME);
    boot.report(TAB);
    await waiting;
    expect(boot.completions).toEqual([{ boot_outcome: 'reported', window_shown_ms: 200, ui_ready_ms: 200 }]);
  });

  it('records interactive completion rather than the earlier parked screen report', async () => {
    const boot = fixture();
    const waiting = boot.start();
    boot.at(1_100);
    boot.report(CHROME);
    boot.report(TAB);
    expect(await waiting).toBe('reported');
    boot.at(1_450);
    boot.interactive();
    boot.at(1_900);
    boot.interactive();
    expect(boot.completions).toEqual([{ boot_outcome: 'reported', window_shown_ms: 100, ui_ready_ms: 450 }]);
  });

  it('cleans synchronously published readiness without retaining subscriptions', async () => {
    const controller = new AbortController();
    const removals: string[] = [];
    const completions: unknown[] = [];
    const waiting = watchWindowBoot(createBootRun(), {
      sources: [TAB], activeSource: () => TAB, signal: controller.signal, startedAt: 0, timeoutMs: 10_000, now: () => 100,
      onReport: (listener) => { listener(TAB); return () => { removals.push('report'); }; },
      onInteractive: (listener) => { listener(TAB, 'ready'); return () => { removals.push('interactive'); }; },
      onRendererGone: () => { throw new Error('A completed boot must not subscribe again'); },
      show: () => {}, afterShow: () => {}, afterReady: () => {}, step: () => {},
      completed: (timing) => { completions.push(timing); },
    });
    expect(await waiting).toBe('reported');
    expect(removals).toEqual(['report', 'interactive']);
    expect(completions).toEqual([{ boot_outcome: 'reported', window_shown_ms: 100, ui_ready_ms: 100 }]);
    controller.abort();
  });

  it('does not reveal an unpainted BrowserWindow when first paint takes longer than the fallback', async () => {
    const boot = fixture({ paint: true, timeoutMs: 1 });
    const waiting = boot.start();
    boot.interactive();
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
    expect(boot.completions).toEqual([]);
    boot.interactive();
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
    boot.interactive();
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
    boot.interactive();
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
      let interactive = (_source: unknown, _phase: 'loading' | 'ready'): void => {};
      const paints: (() => void)[] = [];
      const waiting = watchWindowBoot(launch, {
        sources: [source], activeSource: () => source, signal: controller.signal, startedAt: 0, timeoutMs: 10_000,
        onReport: (listener) => { report = listener; return () => {}; },
        onInteractive: (listener) => { interactive = listener; return () => {}; },
        onPaint: (listener) => { paints.push(listener); return () => {}; },
        onRendererGone: () => () => {},
        show: (_outcome, run) => { owners.push(run.id); },
        afterShow: () => {}, afterReady: () => {}, step: () => {},
        completed: (timing) => { completions.push(timing); },
      });
      return { controller, waiting, report: () => report(source), interactive: () => interactive(source, 'ready'), paint: () => { for (const listener of paints) listener(); } };
    };
    const original = window();
    original.controller.abort();
    expect(await original.waiting).toBe('cancelled');
    const replacement = window();
    original.report();
    original.interactive();
    original.paint();
    expect(owners).toEqual([]);
    replacement.report();
    expect(owners).toEqual([]);
    replacement.paint();
    expect(await replacement.waiting).toBe('reported');
    replacement.interactive();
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
    boot.interactive();
    expect(await waiting).toBe('renderer-gone');
    expect(boot.completions).toEqual([]);
    expect(boot.events.eventNames()).toEqual([]);
  });

  it('does not emit another launch completion when a window is reopened', async () => {
    const boot = fixture();
    const first = boot.start();
    boot.report(CHROME);
    boot.report(TAB);
    boot.interactive();
    await first;
    const reopened = boot.start();
    boot.report(CHROME);
    boot.report(TAB);
    boot.interactive();
    await reopened;
    expect(boot.shows).toEqual(['reported', 'reported']);
    expect(boot.completions).toHaveLength(1);
  });

  it('runs background work on the next turn after interactive content without delaying the reveal', async () => {
    const boot = fixture();
    const waiting = boot.start();
    boot.report(CHROME);
    boot.report(TAB);
    await waiting;
    expect(boot.shows).toEqual(['reported']);
    expect(boot.completions).toEqual([]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(boot.background).toEqual([]);
    boot.interactive();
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
    boot.interactive();
    boot.controller.abort();
    await waiting;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(boot.background).toEqual([]);
  });

  it('keeps maintenance deferred while a timed-out canvas is still loading', async () => {
    const boot = fixture({ timeoutMs: 1 });
    expect(await boot.start()).toBe('timeout');
    boot.report(CHROME);
    boot.report(TAB);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(boot.background).toEqual([]);
    expect(boot.completions).toEqual([]);
    boot.interactive();
    expect(boot.completions).toHaveLength(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(boot.background).toEqual([boot.launch.id]);
    expect(boot.shows).toEqual(['timeout']);
  });

  it('cancels interactive readiness when the revealed window closes before its canvas loads', async () => {
    const boot = fixture();
    const waiting = boot.start();
    boot.report(CHROME);
    boot.report(TAB);
    expect(await waiting).toBe('reported');
    boot.controller.abort();
    boot.interactive();
    expect(boot.launch.phase).toBe('cancelled');
    expect(boot.events.eventNames()).toEqual([]);
    expect(boot.completions).toEqual([]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(boot.background).toEqual([]);
  });

  it('stops a revealed boot when its renderer dies before interactive readiness', async () => {
    const boot = fixture();
    const waiting = boot.start();
    boot.report(CHROME);
    boot.report(TAB);
    expect(await waiting).toBe('reported');
    boot.gone();
    boot.interactive();
    expect(boot.launch.phase).toBe('renderer-gone');
    expect(boot.events.eventNames()).toEqual([]);
    expect(boot.completions).toEqual([]);
    expect(boot.shows).toEqual(['reported']);
  });

  for (const timedOut of [false, true]) {
    it(`keeps distinct interactive-first timing ${timedOut ? 'after timeout' : 'before reveal'}`, async () => {
      const boot = fixture({ timeoutMs: timedOut ? 1 : 10_000 });
      const waiting = boot.start();
      if (timedOut) {
        boot.at(5_000);
        expect(await waiting).toBe('timeout');
      }
      boot.at(5_500);
      boot.interactive();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(boot.background).toEqual([]);
      expect(boot.completions).toEqual([]);
      boot.at(7_500);
      boot.report(CHROME);
      boot.report(TAB);
      expect(await waiting).toBe(timedOut ? 'timeout' : 'reported');
      expect(boot.completions).toEqual([{
        boot_outcome: timedOut ? 'timeout' : 'reported',
        window_shown_ms: timedOut ? 4_000 : 6_500,
        ui_ready_ms: 6_500,
      }]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(boot.background).toEqual([boot.launch.id]);
      expect(boot.shows).toHaveLength(1);
      expect(boot.events.eventNames()).toEqual([]);
    });
  }

  for (const afterReveal of [false, true]) {
    it(`transfers readiness to a replacement active Tab ${afterReveal ? 'after' : 'before'} reveal`, async () => {
      const replacement = {};
      let active = TAB;
      const boot = fixture({ activeSource: () => active });
      const waiting = boot.start();
      boot.report(CHROME);
      if (afterReveal) {
        boot.report(TAB);
        expect(await waiting).toBe('reported');
      }
      active = replacement;
      boot.interactive(TAB);
      boot.report(TAB);
      expect(boot.completions).toEqual([]);
      if (!afterReveal) expect(boot.shows).toEqual([]);
      boot.report(replacement);
      expect(await waiting).toBe('reported');
      boot.interactive(replacement);
      expect(boot.completions).toHaveLength(1);
      expect(boot.shows).toEqual(['reported']);
      expect(boot.events.eventNames()).toEqual([]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(boot.background).toEqual([boot.launch.id]);
    });
  }

  it('starts session restoration needed by a nonempty canvas without waiting for interactive content', async () => {
    const account = Promise.withResolvers<void>();
    const restores: string[] = [];
    const boot = fixture({ afterShow: () => {
      restores.push('started');
      void account.promise.then(() => { boot.interactive(); });
    } });
    const waiting = boot.start();
    boot.report(CHROME);
    boot.report(TAB);
    expect(await waiting).toBe('reported');
    expect(restores).toEqual(['started']);
    expect(boot.completions).toEqual([]);
    expect(boot.background).toEqual([]);
    account.resolve();
    await account.promise;
    expect(boot.completions).toHaveLength(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(boot.background).toEqual([boot.launch.id]);
  });

  it('invalidates a previous ready document before the screen reports filled', async () => {
    const boot = fixture();
    const waiting = boot.start();
    boot.interactive();
    boot.interactive(TAB, 'loading');
    boot.report(CHROME);
    boot.report(TAB);
    expect(await waiting).toBe('reported');
    expect(boot.completions).toEqual([]);
    boot.at(1_750);
    boot.interactive();
    expect(boot.completions).toEqual([{ boot_outcome: 'reported', window_shown_ms: 0, ui_ready_ms: 750 }]);
  });

  it('invalidates the old active source readiness when another Tab fills the window', async () => {
    const replacement = {};
    let active = TAB;
    const boot = fixture({ activeSource: () => active });
    const waiting = boot.start();
    boot.interactive();
    active = replacement;
    boot.report(CHROME);
    boot.report(replacement);
    expect(await waiting).toBe('reported');
    expect(boot.completions).toEqual([]);
    boot.interactive(TAB);
    expect(boot.completions).toEqual([]);
    boot.interactive(replacement);
    expect(boot.completions).toHaveLength(1);
    expect(boot.events.eventNames()).toEqual([]);
  });

  for (const originalReports of [true, false]) it(`completes from an already-ready replacement when the original Tab ${originalReports ? 'reports' : 'times out'}`, async () => {
    class Content extends EventEmitter { readonly mainFrame = {}; }
    const initial = new Content();
    const home = new Content();
    let active = initial;
    const events = new EventEmitter();
    const subscribe = <Arguments extends unknown[]>(name: string, listener: (...args: Arguments) => void): (() => void) => {
      events.on(name, listener);
      return () => { events.off(name, listener); };
    };
    const controller = new AbortController();
    const completions: unknown[] = [];
    const waiting = watchWindowBoot(createBootRun(), {
      sources: [CHROME, initial], activeSource: () => active,
      signal: controller.signal, startedAt: 0, now: () => 100, timeoutMs: originalReports ? 10_000 : 1,
      onReport: (listener) => subscribe('report', listener),
      onRendererGone: (listener) => subscribe('gone', listener),
      onInteractive: (listener) => observeInteractiveSources<Content>({
        onInteractive: (receive) => subscribe('interactive', receive),
        onPresented: (receive) => subscribe('presented', receive),
      }, listener),
      show: () => {}, afterShow: () => {}, afterReady: () => {}, step: () => {},
      completed: (timing) => { completions.push(timing); },
    });
    events.emit('interactive', home, 'ready');
    events.emit('report', home);
    events.emit('interactive', initial, 'loading');
    events.emit('report', CHROME);
    if (originalReports) events.emit('report', initial);
    expect(await waiting).toBe(originalReports ? 'reported' : 'timeout');
    expect(completions).toEqual([]);
    active = home;
    initial.emit('destroyed');
    events.emit('presented', home);
    expect(completions).toEqual([{ boot_outcome: originalReports ? 'reported' : 'timeout', window_shown_ms: 100, ui_ready_ms: 100 }]);
    expect(events.eventNames()).toEqual([]);
    expect(home.eventNames()).toEqual([]);
    expect(initial.eventNames()).toEqual([]);
    controller.abort();
  });
});
