export interface FilledScreenSignals {
  onReport: (listener: (source: unknown) => void) => () => void;
  isExpectedSource: (source: unknown) => boolean;
  onRendererGone: (listener: () => void) => () => void;
  onDeadlineStart?: (listener: () => void) => () => void;
}

export type FilledScreenOutcome = 'reported' | 'timeout' | 'renderer-gone';
type BootPhase = 'launching' | 'window-shown' | 'canvas-ready' | 'timed-out' | 'renderer-gone' | 'cancelled';
export type BootStep = 'ready' | 'identity' | 'recovery' | 'handlers' | 'window-created' | 'window-shown' | 'ui-ready';

export interface BootRun {
  readonly id: number;
  phase: BootPhase;
  readonly steps: Partial<Record<BootStep, number>>;
}

let nextRunId = 0;

export function createBootRun(): BootRun {
  return { id: ++nextRunId, phase: 'launching', steps: {} };
}

interface BootOptions {
  now?: () => number;
  run?: BootRun;
  signal?: AbortSignal;
  onShow?: (outcome: FilledScreenOutcome) => void;
  onReady?: (readyAt: number) => void;
  onPhase?: (phase: BootPhase) => void;
}

/** The backstop is what keeps a renderer that throws before reporting from holding the window closed forever (ONL-1948). */
export function waitForFilledScreen(
  signals: FilledScreenSignals,
  timeoutMs: number,
  options: BootOptions = {},
): Promise<FilledScreenOutcome | 'cancelled'> {
  return new Promise((resolve) => {
    const run = options.run ?? createBootRun();
    if (run.phase !== 'launching') {
      resolve('cancelled');
      return;
    }
    let removeReport: (() => void) | undefined;
    let removeGone: (() => void) | undefined;
    let removeDeadline: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const transition = (next: BootPhase): void => {
      run.phase = next;
      options.onPhase?.(next);
    };
    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      removeReport?.();
      removeGone?.();
      removeDeadline?.();
      options.signal?.removeEventListener('abort', cancel);
    };
    const cancel = (): void => {
      if (run.phase !== 'launching' && run.phase !== 'window-shown' && run.phase !== 'timed-out') return;
      transition('cancelled');
      cleanup();
      resolve('cancelled');
    };
    const show = (outcome: FilledScreenOutcome): void => {
      transition(outcome === 'reported' ? 'window-shown' : outcome === 'timeout' ? 'timed-out' : 'renderer-gone');
      options.onShow?.(outcome);
      resolve(outcome);
    };

    if (options.signal?.aborted) {
      cancel();
      return;
    }
    options.signal?.addEventListener('abort', cancel, { once: true });
    removeReport = signals.onReport((source) => {
      if (run.phase !== 'launching' && run.phase !== 'timed-out') return;
      if (!signals.isExpectedSource(source)) return;
      const readyAt = options.now?.() ?? Date.now();
      cleanup();
      if (run.phase === 'launching') show('reported');
      if (options.signal?.aborted) {
        transition('cancelled');
        return;
      }
      transition('canvas-ready');
      options.onReady?.(readyAt);
    });
    if (run.phase !== 'launching' && run.phase !== 'timed-out') {
      removeReport();
      return;
    }
    removeGone = signals.onRendererGone(() => {
      if (run.phase !== 'launching' && run.phase !== 'timed-out') return;
      cleanup();
      if (run.phase === 'launching') show('renderer-gone');
      else transition('renderer-gone');
    });
    if (run.phase !== 'launching' && run.phase !== 'timed-out') {
      removeGone();
      return;
    }
    const armDeadline = (): void => {
      if (run.phase !== 'launching' || timer !== undefined) return;
      timer = setTimeout(() => {
        if (run.phase === 'launching') show('timeout');
      }, timeoutMs);
    };
    if (signals.onDeadlineStart === undefined) armDeadline();
    else removeDeadline = signals.onDeadlineStart(armDeadline);
  });
}
