import { applyRefreshedFlags, type FirstSignedInRead, type FlagKey } from './index.js';

export type FlagAnswers = Readonly<Partial<Record<FlagKey, boolean>>>;
export type RefreshFlags = (signal: AbortSignal) => Promise<FlagAnswers | undefined>;

const MIN_INTERVAL_MS = 60_000;
const TIMEOUT_MS = 15_000;
export const FLAG_REFRESH_CADENCE_MS = 5 * 60_000;

type Reading = { phase: 'reading'; controller: AbortController; timer: ReturnType<typeof setTimeout> };
type State = { phase: 'idle' } | Reading | { phase: 'stopped' };

export function createFlagRefresh(
  provider: object,
  announce: (change: FirstSignedInRead) => void,
  { now = () => performance.now(), timeoutMs = TIMEOUT_MS } = {},
) {
  const capability: unknown = Reflect.get(provider, 'refreshFlags');
  if (typeof capability !== 'function') return undefined;
  const read = capability as RefreshFlags;
  let state: State = { phase: 'idle' };
  let nextReadAt = -Infinity;

  function end(owner: Reading, phase: 'idle' | 'stopped'): boolean {
    if (state !== owner) return false;
    state = { phase };
    clearTimeout(owner.timer);
    return true;
  }

  function cancel(phase: 'idle' | 'stopped'): void {
    if (state.phase === 'stopped') return;
    if (state.phase === 'idle') {
      state = { phase };
      return;
    }
    const owner = state;
    if (end(owner, phase)) owner.controller.abort();
  }

  return {
    async request(): Promise<void> {
      const started = now();
      if (state.phase !== 'idle' || started < nextReadAt) return;
      nextReadAt = started + MIN_INTERVAL_MS;
      const controller = new AbortController();
      const timer = setTimeout(() => { if (end(owner, 'idle')) controller.abort(); }, timeoutMs);
      timer.unref();
      const owner: Reading = { phase: 'reading', controller, timer };
      state = owner;
      let answers: FlagAnswers | undefined;
      try {
        answers = await read.call(provider, controller.signal);
      } catch {
        // An unavailable read leaves this launch's answers alone.
      }
      if (!end(owner, 'idle') || answers === undefined) return;
      const change = applyRefreshedFlags(answers);
      if (change.turnedOn.length > 0 || change.failed.length > 0) announce(change);
    },
    accountChanged: () => cancel('idle'),
    stop: () => cancel('stopped'),
  };
}
