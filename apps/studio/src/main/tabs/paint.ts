export interface TabPaintSource {
  isDestroyed(): boolean;
  capturePage(rect: { x: number; y: number; width: number; height: number }, options: { stayHidden: true; stayAwake: true }): Promise<{ isEmpty(): boolean }>;
}

export const TAB_PAINT_TIMEOUT_MS = 15_000;
export const TAB_FIRST_PAINT_TIMEOUT_MS = 45_000;
/** A Tab the user picked reaches the screen within this, painted or not (ONL-3121). */
export const TAB_PRESENT_DEADLINE_MS = 4_000;
/** How long a wait leaves a view that answered with no frame before asking again. */
export const CAPTURE_RETRY_MS = 150;

export interface TabPaintGate {
  request(): void;
  presented(): void;
  restart(): void;
  recapture(): void;
  cancel(): void;
  deadline(owner: object, timeoutMs: number, elapsed: () => void): () => void;
}

export type TabCaptureResult = 'empty' | 'painted' | 'rejected';

export interface TabPaintGateDeps {
  contents: TabPaintSource;
  completion?: 'capture' | 'renderer';
  painted: () => void;
  failed: () => void;
  timeoutMs?: number | null;
  captured?: (result: TabCaptureResult) => void;
}

export function createTabPaintGate({ contents, completion = 'capture', painted, failed, timeoutMs = TAB_PAINT_TIMEOUT_MS, captured }: TabPaintGateDeps): TabPaintGate {
  let phase: 'idle' | 'pending' | 'overdue' | 'overdue-pending' | 'cancelled' = 'idle';
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const deadlines = new Map<object, { at: number; elapsed: () => void }>();
  const defaultOwner = {};
  const cancelled = (): boolean => phase === 'cancelled';
  // ⚠️ Transitions only: a gate that never paints retries every 150ms, and the trace behind this is a synchronous disk write (ONL-3153).
  let reported: TabCaptureResult | undefined;
  const report = (result: TabCaptureResult): void => {
    if (result === reported) return;
    reported = result;
    captured?.(result);
  };
  const invalidate = (): void => {
    generation += 1;
    phase = phase === 'overdue' || phase === 'overdue-pending' ? 'overdue' : phase === 'cancelled' ? 'cancelled' : 'idle';
    reported = undefined;
    clearTimeout(retry);
  };
  const armDeadline = (): void => {
    clearTimeout(timer);
    if (phase === 'cancelled' || deadlines.size === 0) return;
    const next = Math.min(...[...deadlines.values()].map(deadline => deadline.at));
    timer = setTimeout(() => {
      if (phase === 'cancelled' || contents.isDestroyed()) return;
      const due = [...deadlines].filter(([, deadline]) => deadline.at <= performance.now());
      for (const [owner, deadline] of due) {
        if (cancelled()) break;
        if (deadlines.get(owner) !== deadline) continue;
        deadlines.delete(owner);
        if (deadlines.size === 0) {
          phase = phase === 'pending' ? 'overdue-pending' : 'overdue';
          clearTimeout(retry);
        }
        deadline.elapsed();
      }
      armDeadline();
    }, Math.max(0, next - performance.now()));
    timer.unref?.();
  };
  const deadline = (owner: object, delayMs: number, elapsed: () => void): (() => void) => {
    if (phase === 'cancelled') return () => {};
    deadlines.set(owner, { at: performance.now() + delayMs, elapsed });
    if (phase === 'overdue') phase = 'idle';
    else if (phase === 'overdue-pending') phase = 'pending';
    armDeadline();
    return () => { deadlines.delete(owner); armDeadline(); };
  };
  const restart = (): void => {
    if (phase === 'cancelled') return;
    invalidate();
    if (timeoutMs !== null) deadline(defaultOwner, timeoutMs, failed);
  };
  const cancel = (): void => {
    phase = 'cancelled';
    invalidate();
    deadlines.clear();
    clearTimeout(timer);
  };
  const presented = (): void => {
    if (phase === 'cancelled' || contents.isDestroyed()) return;
    cancel();
    painted();
  };
  const request = (): void => {
    if (phase === 'cancelled' || phase === 'pending' || phase === 'overdue-pending' || contents.isDestroyed()) return;
    clearTimeout(retry);
    phase = phase === 'overdue' ? 'overdue-pending' : 'pending';
    const requested = generation;
    void contents.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true, stayAwake: true }).then(image => {
      if (phase === 'cancelled' || requested !== generation || contents.isDestroyed()) return;
      phase = phase === 'overdue-pending' ? 'overdue' : 'idle';
      const empty = image.isEmpty();
      report(empty ? 'empty' : 'painted');
      if (empty) retryCapture();
      else if (completion === 'capture') presented();
    }, () => {
      if (phase === 'cancelled' || requested !== generation || contents.isDestroyed()) return;
      phase = phase === 'overdue-pending' ? 'overdue' : 'idle';
      report('rejected');
      retryCapture();
    });
  };
  const retryCapture = (): void => {
    if (phase !== 'overdue' && phase !== 'cancelled') retry = setTimeout(request, CAPTURE_RETRY_MS);
  };
  const recapture = (): void => {
    if (phase === 'cancelled') return;
    invalidate();
    request();
  };
  restart();
  return { request, presented, restart, recapture, cancel, deadline };
}
