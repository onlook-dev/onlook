import type { RendererGoneReason } from './health.js';
import { TAB_FIRST_PAINT_TIMEOUT_MS } from './paint.js';
import { unrefTimer } from './timers.js';

interface Failure { reason: RendererGoneReason; exitCode: number }
interface Attempt { owner: number; attempts: number; failure?: Failure; pendingFailure?: Failure }

export type ViewLifecycleState =
  | (Attempt & { phase: 'creating'; timer?: ReturnType<typeof setTimeout> })
  | (Attempt & { phase: 'live' | 'failed' | 'gone' })
  | (Attempt & { phase: 'retrying'; timer: ReturnType<typeof setTimeout> });

export class TabViewLifecycle {
  private current: ViewLifecycleState;

  constructor(owner: number, private readonly port: {
    isCurrent(owner: number): boolean;
    recreate(): number;
    changed(): void;
    report(failure: Failure, reason: 'recovered' | 'exhausted' | 'cancelled', attempts: number): void;
  }, ready = false) {
    this.current = { phase: ready ? 'live' : 'creating', owner, attempts: 0 };
  }

  get state(): Readonly<ViewLifecycleState> { return this.current; }

  defersStartupCrash(owner: number): boolean {
    const state = this.current;
    return state.owner === owner && (state.phase === 'creating' || state.phase === 'retrying' ||
      (state.phase === 'failed' && state.attempts > 0));
  }

  get recovery(): 'retrying' | 'failed' | undefined {
    if (this.current.phase === 'failed') return 'failed';
    if (this.current.phase === 'retrying' || (this.current.phase === 'creating' && this.current.failure !== undefined)) return 'retrying';
    return undefined;
  }

  accepts(owner: number): boolean {
    return this.current.owner === owner && (this.current.phase === 'creating' || this.current.phase === 'live') && this.port.isCurrent(owner);
  }

  ready(owner: number): void {
    if (!this.accepts(owner) || this.current.phase !== 'creating') return;
    const previous = this.current;
    clearTimeout(previous.timer);
    this.current = { phase: 'live', owner, attempts: 0 };
    if (previous.failure === undefined) return;
    if (previous.pendingFailure !== undefined) this.port.report(previous.pendingFailure, 'recovered', previous.attempts);
    this.port.changed();
  }

  rendererGone(owner: number, reason: RendererGoneReason, exitCode: number): boolean {
    if (!this.accepts(owner)) return true;
    const previous = this.current;
    if (previous.phase === 'creating') clearTimeout(previous.timer);
    const failure = previous.failure ?? { reason, exitCode };
    const retries = reason === 'launch-failed' || (reason === 'crashed' && previous.phase === 'creating');
    const pendingFailure = retries ? (reason === 'crashed' ? { reason, exitCode } : previous.pendingFailure ?? { reason, exitCode }) : previous.pendingFailure;
    if (!retries || previous.attempts >= 2) {
      this.current = { phase: 'failed', owner, attempts: previous.attempts, failure };
      if (pendingFailure !== undefined) this.port.report(pendingFailure, 'exhausted', previous.attempts);
      this.port.changed();
      return previous.failure !== undefined;
    }
    const retrying: Extract<ViewLifecycleState, { phase: 'retrying' }> = {
      phase: 'retrying', owner, attempts: previous.attempts, failure, pendingFailure,
      timer: unrefTimer(() => this.retry(retrying), previous.attempts === 0 ? 500 : 1500),
    };
    this.current = retrying;
    this.port.changed();
    return true;
  }

  private retry(previous: Extract<ViewLifecycleState, { phase: 'retrying' }>): void {
    if (this.current !== previous) return;
    if (!this.port.isCurrent(previous.owner)) { this.close(); return; }
    this.createAttempt(previous.owner, previous.attempts + 1, previous.failure, previous.pendingFailure);
  }

  reload(): void {
    const previous = this.current;
    if (previous.phase !== 'failed' || !this.port.isCurrent(previous.owner)) return;
    this.createAttempt(previous.owner, 0, previous.failure);
  }

  private createAttempt(previousOwner: number, attempts: number, failure: Failure | undefined, pendingFailure?: Failure): void {
    const creating: ViewLifecycleState = { phase: 'creating', owner: previousOwner, attempts, failure, pendingFailure };
    this.current = creating;
    try {
      const owner = this.port.recreate();
      if (this.current !== creating) return;
      this.current = { ...creating, owner, timer: unrefTimer(() => this.timedOut(owner), TAB_FIRST_PAINT_TIMEOUT_MS) };
    } catch {
      this.current = { phase: 'failed', owner: previousOwner, attempts, failure };
      if (pendingFailure !== undefined) this.port.report(pendingFailure, 'exhausted', attempts);
    }
    this.port.changed();
  }

  private timedOut(owner: number): void {
    const previous = this.current;
    if (!this.accepts(owner) || previous.phase !== 'creating') return;
    this.current = { phase: 'failed', owner, attempts: previous.attempts, failure: previous.failure };
    if (previous.pendingFailure !== undefined) this.port.report(previous.pendingFailure, 'exhausted', previous.attempts);
    this.port.changed();
  }

  close(): void {
    const previous = this.current;
    if (previous.phase === 'gone') return;
    if (previous.phase === 'retrying' || previous.phase === 'creating') clearTimeout(previous.timer);
    this.current = { phase: 'gone', owner: previous.owner, attempts: previous.attempts };
    if (previous.pendingFailure !== undefined) this.port.report(previous.pendingFailure, 'cancelled', previous.attempts);
  }
}
