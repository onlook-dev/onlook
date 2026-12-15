import { NO_LAUNCH_CHECK_QUEUED, type HarnessId, type LaunchCheckQueue } from '@studio/events';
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
  queued(): LaunchCheckQueue;
}

/**
 * The launch's one agent start: it waits until the launch has reached the product, runs once, and
 * the quit ends it. A signed-out launch starts nothing, however many times it is asked (ONL-3438).
 */
export function agentLaunchChecks(
  steps: LaunchCheckSteps,
  { reached = hasReachedProduct, onQueued = () => undefined }: { reached?: () => boolean; onQueued?: (queue: LaunchCheckQueue) => void } = {},
): LaunchChecks {
  let phase: 'waiting' | 'started' | 'stopped' = 'waiting';
  let queue: LaunchCheckQueue = NO_LAUNCH_CHECK_QUEUED;
  const setQueue = (next: LaunchCheckQueue): void => {
    if (next.claude === queue.claude && next.codex === queue.codex) return;
    queue = next;
    onQueued(queue);
  };
  const release = (harness: HarnessId): void => setQueue({ ...queue, [harness]: false });
  // Probed before the pre-checks: they spawn the same binary, and the probe's grace aborts a cold extract (ONL-2186).
  const ordered: { run: () => Promise<unknown>; answers?: HarnessId }[] = [
    { run: () => steps.probe() },
    { run: () => steps.checkClaude(), answers: 'claude' },
    { run: () => steps.checkCodex(), answers: 'codex' },
  ];
  return {
    note: async () => {
      if (phase !== 'waiting' || !reached()) return;
      phase = 'started';
      setQueue({ claude: true, codex: true });
      try {
        for (const step of ordered) {
          // Asked again per step: a sign-out part-way through must not start the step after it.
          if (phase !== 'started' || !reached()) return;
          await step.run().catch(() => undefined);
          if (step.answers !== undefined) release(step.answers);
        }
      } finally {
        setQueue(NO_LAUNCH_CHECK_QUEUED);
      }
    },
    stop: () => {
      phase = 'stopped';
      setQueue(NO_LAUNCH_CHECK_QUEUED);
    },
    queued: () => queue,
  };
}
