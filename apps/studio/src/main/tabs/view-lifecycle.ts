import type { RendererGoneReason } from './health.js';
import { TAB_FIRST_PAINT_TIMEOUT_MS } from './paint.js';
import { unrefTimer } from './timers.js';

interface Failure { reason: RendererGoneReason; exitCode: number }
interface Attempt { owner: number; attempts: number; failure?: Failure }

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

  get state(): ViewLifecycleState { return this.current; }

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
    this.port.report(previous.failure, 'recovered', previous.attempts);
    this.port.changed();
  }

  rendererGone(owner: number, reason: RendererGoneReason, exitCode: number): boolean {
    if (!this.accepts(owner)) return true;
    const previous = this.current;
    if (previous.phase === 'creating') clearTimeout(previous.timer);
    const failure = previous.failure ?? { reason, exitCode };
    const retries = reason === 'launch-failed' || (reason === 'crashed' && previous.phase === 'creating');
    if (!retries || previous.attempts >= 2) {
      this.current = { phase: 'failed', owner, attempts: previous.attempts, failure };
      if (previous.failure !== undefined) this.port.report(failure, 'exhausted', previous.attempts);
      this.port.changed();
      return previous.failure !== undefined;
    }
    const retrying: Extract<ViewLifecycleState, { phase: 'retrying' }> = {
      phase: 'retrying', owner, attempts: previous.attempts, failure,
      timer: unrefTimer(() => this.retry(retrying), previous.attempts === 0 ? 500 : 1500),
    };
    this.current = retrying;
    this.port.changed();
    return true;
  }

  private retry(previous: Extract<ViewLifecycleState, { phase: 'retrying' }>): void {
    if (this.current !== previous) return;
    if (!this.port.isCurrent(previous.owner)) { this.close(); return; }
    this.createAttempt(previous.owner, previous.attempts + 1, previous.failure);
  }

  reload(): void {
    const previous = this.current;
    if (previous.phase !== 'failed' || !this.port.isCurrent(previous.owner)) return;
    this.createAttempt(previous.owner, 0, previous.failure);
  }

  private createAttempt(previousOwner: number, attempts: number, failure: Failure | undefined): void {
    const creating: ViewLifecycleState = { phase: 'creating', owner: previousOwner, attempts, failure };
    this.current = creating;
    try {
      const owner = this.port.recreate();
      if (this.current !== creating) return;
      this.current = { ...creating, owner, timer: unrefTimer(() => this.timedOut(owner), TAB_FIRST_PAINT_TIMEOUT_MS) };
    } catch {
      this.current = { phase: 'failed', owner: previousOwner, attempts, failure };
      if (failure !== undefined) this.port.report(failure, 'exhausted', attempts);
    }
    this.port.changed();
  }

  private timedOut(owner: number): void {
    const previous = this.current;
    if (!this.accepts(owner) || previous.phase !== 'creating') return;
    this.current = { phase: 'failed', owner, attempts: previous.attempts, failure: previous.failure };
    if (previous.failure !== undefined) this.port.report(previous.failure, 'exhausted', previous.attempts);
    this.port.changed();
  }

  close(): void {
    const previous = this.current;
    if (previous.phase === 'gone') return;
    if (previous.phase === 'retrying' || previous.phase === 'creating') clearTimeout(previous.timer);
    this.current = { phase: 'gone', owner: previous.owner, attempts: previous.attempts };
    if (previous.failure !== undefined && previous.phase !== 'failed') this.port.report(previous.failure, 'cancelled', previous.attempts);
  }
}
