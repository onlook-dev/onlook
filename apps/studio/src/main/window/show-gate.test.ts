import { describe, expect, it } from 'bun:test';
import { waitForFilledScreen, type FilledScreenSignals } from './show-gate.js';

const OURS = { id: 'ours' };
const ANOTHER_WINDOW = { id: 'another' };

function fakeSignals(): {
  signals: FilledScreenSignals;
  report: (source: unknown) => void;
  rendererGone: () => void;
  isReportListenerRemoved: () => boolean;
} {
  let reportListener: ((source: unknown) => void) | undefined;
  let goneListener: (() => void) | undefined;
  let removals = 0;

  return {
    signals: {
      onReport: (listener) => {
        reportListener = listener;
        return () => {
          removals += 1;
        };
      },
      isExpectedSource: (source) => source === OURS,
      onRendererGone: (listener) => {
        goneListener = listener;
        return () => {};
      },
    },
    report: (source) => reportListener?.(source),
    rendererGone: () => goneListener?.(),
    isReportListenerRemoved: () => removals > 0,
  };
}

async function settledWithin<T>(promise: Promise<T>, ms: number): Promise<T | 'pending'> {
  return Promise.race([
    promise,
    new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), ms)),
  ]);
}

describe('waitForFilledScreen', () => {
  it('ignores a report from a window that is not ours', async () => {
    const fake = fakeSignals();
    const waiting = waitForFilledScreen(fake.signals, 10_000);

    fake.report(ANOTHER_WINDOW);

    expect(await settledWithin(waiting, 50)).toBe('pending');
    expect(fake.isReportListenerRemoved()).toBe(false);
  });

  it('settles on our own report, and stops listening', async () => {
    const fake = fakeSignals();
    const waiting = waitForFilledScreen(fake.signals, 10_000);

    fake.report(OURS);

    expect(await waiting).toBe('reported');
    expect(fake.isReportListenerRemoved()).toBe(true);
  });

  it('settles on the backstop when nothing reports', async () => {
    const fake = fakeSignals();

    expect(await waitForFilledScreen(fake.signals, 20)).toBe('timeout');
    expect(fake.isReportListenerRemoved()).toBe(false);
  });

  it('settles when the renderer dies, rather than waiting out the backstop', async () => {
    const fake = fakeSignals();
    const waiting = waitForFilledScreen(fake.signals, 10_000);

    fake.rendererGone();

    expect(await waiting).toBe('renderer-gone');
    expect(fake.isReportListenerRemoved()).toBe(true);
  });

  it('records readiness after the timeout without showing the window twice', async () => {
    const fake = fakeSignals();
    const completions: number[] = [];
    const waiting = waitForFilledScreen(fake.signals, 1, {
      onReady: () => completions.push(1),
    });

    expect(await waiting).toBe('timeout');
    expect(fake.isReportListenerRemoved()).toBe(false);
    fake.report(OURS);
    fake.report(OURS);
    expect(completions).toEqual([1]);
    expect(fake.isReportListenerRemoved()).toBe(true);
  });

  it('cancels a closed window and ignores its late reports', async () => {
    const fake = fakeSignals();
    const controller = new AbortController();
    let completions = 0;
    const waiting = waitForFilledScreen(fake.signals, 10_000, {
      signal: controller.signal,
      onReady: () => { completions += 1; },
    });
    controller.abort();
    fake.report(OURS);

    expect(await waiting).toBe('cancelled');
    expect(completions).toBe(0);
    expect(fake.isReportListenerRemoved()).toBe(true);
  });

  it('keeps one phase owner through timeout and late readiness', async () => {
    const fake = fakeSignals();
    const phases: string[] = [];
    const shows: string[] = [];
    const waiting = waitForFilledScreen(fake.signals, 1, {
      onPhase: (phase) => phases.push(phase),
      onShow: (outcome) => shows.push(outcome),
    });
    await waiting;
    fake.report(ANOTHER_WINDOW);
    fake.report(OURS);
    fake.rendererGone();
    expect(phases).toEqual(['timed-out', 'canvas-ready']);
    expect(shows).toEqual(['timeout']);
  });

  it('ignores a stale report after cancellation during a timed-out launch', async () => {
    const fake = fakeSignals();
    const controller = new AbortController();
    const phases: string[] = [];
    const waiting = waitForFilledScreen(fake.signals, 1, {
      signal: controller.signal,
      onPhase: (phase) => phases.push(phase),
    });
    await waiting;
    controller.abort();
    fake.report(OURS);
    expect(phases).toEqual(['timed-out', 'cancelled']);
  });

  it('does not report completion when the window closes while it is being shown', async () => {
    const fake = fakeSignals();
    const controller = new AbortController();
    let completions = 0;
    const waiting = waitForFilledScreen(fake.signals, 10_000, {
      signal: controller.signal,
      onShow: () => controller.abort(),
      onReady: () => { completions += 1; },
    });
    fake.report(OURS);
    expect(await waiting).toBe('reported');
    expect(completions).toBe(0);
  });
});
