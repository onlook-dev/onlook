import { hasReachedProduct } from '../onboarding/reached.js';

export interface LaunchChecks {
  /** At launch, and again whenever the account session changes. */
  note(): Promise<void>;
  /** The quit. A launch still waiting never starts one. */
  stop(): void;
}

/**
 * The launch's one agent start: it waits until the launch has reached the product, runs once, and
 * the quit ends it. A signed-out launch starts nothing, however many times it is asked (ONL-3438).
 */
export function launchChecks(
  run: () => Promise<void>,
  reached: () => boolean = hasReachedProduct,
): LaunchChecks {
  let phase: 'waiting' | 'started' | 'stopped' = 'waiting';
  return {
    note: async () => {
      if (phase !== 'waiting' || !reached()) return;
      phase = 'started';
      await run();
    },
    stop: () => {
      if (phase === 'waiting') phase = 'stopped';
    },
  };
}
