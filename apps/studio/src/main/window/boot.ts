import { createBootRun, waitForFilledScreen, type BootRun, type BootStep, type FilledScreenOutcome, type FilledScreenSignals } from './show-gate.js';
import type { InteractivePhase } from './interactive.js';

export type { BootStep } from './show-gate.js';

interface WindowBootOptions {
  sources: readonly unknown[];
  activeSource: () => unknown;
  onReport: FilledScreenSignals['onReport'];
  onInteractive: (listener: (source: unknown, phase: InteractivePhase) => void) => () => void;
  onRendererGone: FilledScreenSignals['onRendererGone'];
  onPaint?: (listener: () => void) => () => void;
  signal: AbortSignal;
  startedAt: number;
  timeoutMs: number;
  now?: () => number;
  show: (outcome: FilledScreenOutcome, run: BootRun) => void;
  afterShow: () => void;
  afterReady: (run: BootRun) => void;
  step: (step: BootStep, run: BootRun) => void;
  phase?: (phase: BootRun['phase'], run: BootRun) => void;
  completed: (timing: { boot_outcome: FilledScreenOutcome; window_shown_ms: number; ui_ready_ms: number }) => void;
}

export function watchWindowBoot(launch: BootRun, options: WindowBootOptions): Promise<FilledScreenOutcome | 'cancelled'> {
  const run = launch.phase === 'launching' ? launch : createBootRun();
  const now = options.now ?? Date.now;
  const paintSource = {};
  const pending = new Set(options.onPaint === undefined ? options.sources : [...options.sources, paintSource]);
  const reported = new Set<unknown>();
  let activeSource = options.activeSource();
  let reconcileFilled: ((source: unknown) => void) | undefined;
  let resetInteractive: (() => void) | undefined;
  let shown: { outcome: FilledScreenOutcome; elapsedMs: number } | undefined;
  const replaceActiveSource = (): void => {
    const current = options.activeSource();
    if (current === activeSource) return;
    resetInteractive?.();
    pending.delete(activeSource);
    activeSource = current;
    if (!reported.has(activeSource)) pending.add(activeSource);
  };
  options.step('window-created', run);
  return waitForFilledScreen({
    onReport: (listener) => {
      reconcileFilled = listener;
      const report = (source: unknown): void => {
        reported.add(source);
        listener(source);
      };
      const removeReport = options.onReport(report);
      const removePaint = options.onPaint?.(() => report(paintSource));
      return () => {
        reconcileFilled = undefined;
        removeReport();
        removePaint?.();
      };
    },
    isExpectedSource: (source) => {
      replaceActiveSource();
      pending.delete(source);
      return pending.size === 0;
    },
    onRendererGone: options.onRendererGone,
    onInteractive: (listener) => {
      resetInteractive = () => listener('loading');
      const unsubscribe = options.onInteractive((source, phase) => {
        if (options.signal.aborted || run.phase === 'canvas-ready' || run.phase === 'renderer-gone' || run.phase === 'cancelled') return;
        replaceActiveSource();
        if (activeSource === undefined || source !== activeSource) return;
        listener(phase);
        if (phase === 'ready' && reported.has(source)) reconcileFilled?.(source);
      });
      return () => { resetInteractive = undefined; unsubscribe(); };
    },
    ...(options.onPaint === undefined ? {} : { onDeadlineStart: options.onPaint }),
  }, options.timeoutMs, {
    run,
    now,
    signal: options.signal,
    onPhase: (phase) => options.phase?.(phase, run),
    onShow: (outcome) => {
      shown = { outcome, elapsedMs: now() - options.startedAt };
      options.show(outcome, run);
      options.step('window-shown', run);
      if (!options.signal.aborted) options.afterShow();
    },
    onFilled: () => options.step('ui-ready', run),
    onReady: (readyAt) => {
      options.step('canvas-ready', run);
      setImmediate(() => {
        if (!options.signal.aborted && run.phase === 'canvas-ready') options.afterReady(run);
      });
      if (shown === undefined || run !== launch) return;
      options.completed({
        boot_outcome: shown.outcome,
        window_shown_ms: shown.elapsedMs,
        ui_ready_ms: readyAt - options.startedAt,
      });
    },
  });
}
