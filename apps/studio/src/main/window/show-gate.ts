import type { InteractivePhase } from './interactive.js';

export interface FilledScreenSignals {
  onReport: (listener: (source: unknown) => void) => () => void;
  isExpectedSource: (source: unknown) => boolean;
  onRendererGone: (listener: () => void) => () => void;
  onDeadlineStart?: (listener: () => void) => () => void;
  onInteractive?: (listener: (phase: InteractivePhase) => void) => () => void;
}

export type FilledScreenOutcome = 'reported' | 'timeout' | 'renderer-gone';
type BootPhase = 'launching' | 'window-shown' | 'canvas-ready' | 'timed-out' | 'renderer-gone' | 'cancelled';
export type BootStep = 'ready' | 'identity' | 'recovery' | 'handlers' | 'window-created' | 'window-shown' | 'ui-ready' | 'canvas-ready';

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
  onFilled?: () => void;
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
    let removeInteractive: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let filledAt: number | undefined;
    let interactiveAt: number | undefined;

    const transition = (next: BootPhase): void => {
      run.phase = next;
      options.onPhase?.(next);
    };
    const stopRevealWatch = (): void => {
      if (timer) clearTimeout(timer);
      removeReport?.();
      removeDeadline?.();
    };
    const cleanup = (): void => {
      stopRevealWatch();
      removeGone?.();
      removeInteractive?.();
      options.signal?.removeEventListener('abort', cancel);
    };
    const isPending = (): boolean => run.phase === 'launching' || run.phase === 'window-shown' || run.phase === 'timed-out';
    const cancel = (): void => {
      if (!isPending()) return;
      transition('cancelled');
      cleanup();
      resolve('cancelled');
    };
    const show = (outcome: FilledScreenOutcome): void => {
      transition(outcome === 'reported' ? 'window-shown' : outcome === 'timeout' ? 'timed-out' : 'renderer-gone');
      resolve(outcome);
      options.onShow?.(outcome);
    };
    const complete = (): void => {
      if (!isPending() || options.signal?.aborted || filledAt === undefined || interactiveAt === undefined) return;
      transition('canvas-ready');
      cleanup();
      options.onReady?.(Math.max(filledAt, interactiveAt));
    };

    if (options.signal?.aborted) {
      cancel();
      return;
    }
    options.signal?.addEventListener('abort', cancel, { once: true });
    removeReport = signals.onReport((source) => {
      if (!isPending() || filledAt !== undefined) return;
      if (!signals.isExpectedSource(source)) return;
      filledAt = options.now?.() ?? Date.now();
      if (signals.onInteractive === undefined) interactiveAt = filledAt;
      stopRevealWatch();
      options.onFilled?.();
      if (run.phase === 'launching') show('reported');
      complete();
    });
    if (!isPending()) {
      removeReport();
      return;
    }
    removeInteractive = signals.onInteractive?.((phase) => {
      if (!isPending()) return;
      if (phase === 'loading') {
        interactiveAt = undefined;
        return;
      }
      if (interactiveAt !== undefined) return;
      interactiveAt = options.now?.() ?? Date.now();
      complete();
    });
    if (!isPending()) {
      removeInteractive?.();
      return;
    }
    removeGone = signals.onRendererGone(() => {
      if (!isPending()) return;
      cleanup();
      if (run.phase === 'launching') show('renderer-gone');
      else transition('renderer-gone');
    });
    if (!isPending()) {
      removeGone();
      return;
    }
    if (run.phase !== 'launching') return;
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
