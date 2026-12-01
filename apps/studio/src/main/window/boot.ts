import { createBootRun, waitForFilledScreen, type BootRun, type FilledScreenOutcome, type FilledScreenSignals } from './show-gate.js';

export type BootStep = 'ready' | 'identity' | 'recovery' | 'handlers' | 'window-created' | 'window-shown' | 'ui-ready';

interface WindowBootOptions {
  sources: readonly unknown[];
  onReport: FilledScreenSignals['onReport'];
  onRendererGone: FilledScreenSignals['onRendererGone'];
  onPaint?: (listener: () => void) => () => void;
  signal: AbortSignal;
  startedAt: number;
  timeoutMs: number;
  now?: () => number;
  show: (outcome: FilledScreenOutcome, run: BootRun) => void;
  afterShow: (run: BootRun) => void;
  step: (step: BootStep, run: BootRun) => void;
  phase: (phase: BootRun['phase'], run: BootRun) => void;
  completed: (timing: { boot_outcome: FilledScreenOutcome; window_shown_ms: number; ui_ready_ms: number }) => void;
}

export function watchWindowBoot(launch: BootRun, options: WindowBootOptions): Promise<FilledScreenOutcome | 'cancelled'> {
  const run = launch.phase === 'launching' ? launch : createBootRun();
  const now = options.now ?? Date.now;
  const paintSource = {};
  const pending = new Set(options.onPaint === undefined ? options.sources : [...options.sources, paintSource]);
  let shown: { outcome: FilledScreenOutcome; elapsedMs: number } | undefined;
  options.step('window-created', run);
  return waitForFilledScreen({
    onReport: (listener) => {
      const removeReport = options.onReport(listener);
      const removePaint = options.onPaint?.(() => listener(paintSource));
      return () => {
        removeReport();
        removePaint?.();
      };
    },
    isExpectedSource: (source) => {
      pending.delete(source);
      return pending.size === 0;
    },
    onRendererGone: options.onRendererGone,
    ...(options.onPaint === undefined ? {} : { onDeadlineStart: options.onPaint }),
  }, options.timeoutMs, {
    run,
    now,
    signal: options.signal,
    onPhase: (phase) => options.phase(phase, run),
    onShow: (outcome) => {
      shown = { outcome, elapsedMs: now() - options.startedAt };
      options.show(outcome, run);
      options.step('window-shown', run);
      setImmediate(() => {
        if (!options.signal.aborted) options.afterShow(run);
      });
    },
    onReady: (readyAt) => {
      options.step('ui-ready', run);
      if (shown === undefined || run !== launch) return;
      options.completed({
        boot_outcome: shown.outcome,
        window_shown_ms: shown.elapsedMs,
        ui_ready_ms: readyAt - options.startedAt,
      });
    },
  });
}
