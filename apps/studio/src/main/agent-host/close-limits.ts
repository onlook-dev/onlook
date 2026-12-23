import { type DeadlineClock, systemClock } from '../env/deadline.js';

// `DISPOSE_SESSION_LIMIT_MS` exceeds the interrupt limit plus the tick allowance, or quit gives up before `agent_session_ended` is recorded (ONL-2254).
export const CLOSE_INTERRUPT_LIMIT_MS = 250;

/** Projects are waited on in parallel, so quit costs one of these, not N. */
export const DISPOSE_SESSION_LIMIT_MS = 400;

/** Not `withDeadline`: the clock is a parameter, so a test decides when a limit expires instead of racing a real one (ONL-3513). */
export function settleWithin(work: Promise<unknown>, ms: number, clock: DeadlineClock = systemClock): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const expiry = clock.after(ms, () => resolve(false));
    const settled = (): void => {
      expiry();
      resolve(true);
    };
    void work.then(settled, settled);
  });
}
