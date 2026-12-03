import { hasReachedProduct } from '../onboarding/reached.js';

export interface LaunchCheckSteps {
  probe(): Promise<unknown>;
  checkClaude(): Promise<unknown>;
  checkCodex(): Promise<unknown>;
}

export interface LaunchChecks {
  /** At launch, and again whenever the account session or the agent choice changes. */
  note(): Promise<void>;
  /** The quit. A launch still waiting never starts, and one part-way through stops where it is. */
  stop(): void;
}

/**
 * The launch's one agent start: it waits until the launch has reached the product, runs once, and
 * the quit ends it. A signed-out launch starts nothing, however many times it is asked (ONL-3438).
 */
export function agentLaunchChecks(
  steps: LaunchCheckSteps,
  reached: () => boolean = hasReachedProduct,
): LaunchChecks {
  let phase: 'waiting' | 'started' | 'stopped' = 'waiting';
  // Probed before the pre-checks: they spawn the same binary, and the probe's grace aborts a cold extract (ONL-2186).
  const ordered = [() => steps.probe(), () => steps.checkClaude(), () => steps.checkCodex()];
  return {
    note: async () => {
      if (phase !== 'waiting' || !reached()) return;
      phase = 'started';
      for (const step of ordered) {
        // Asked again per step: a sign-out part-way through must not start the step after it.
        if (phase !== 'started' || !reached()) return;
        await step().catch(() => undefined);
      }
    },
    stop: () => {
      phase = 'stopped';
    },
  };
}
