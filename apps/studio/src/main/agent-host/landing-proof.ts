import { proofSwitchOn } from '../diagnostics/gate.js';

/** The points in a start where it can be parked: each one sits in front of an intent check (ONL-3524). */
export type StartCheckpoint = 'planned' | 'restored';

/** The proof runner's seat (ONL-2265): armed at a checkpoint, every start parks there until `release`. */
export interface LandingProofHook {
  arm(checkpoint?: StartCheckpoint): void;
  parked(): string[];
  release(): void;
}

export type LandingProofGlobal = typeof globalThis & { __studioLandingProof?: LandingProofHook };

let armedAt: StartCheckpoint | undefined;
const held: { cwd: string; resume: () => void }[] = [];

export function installLandingProofHook(): void {
  if (!proofSwitchOn('STUDIO_LANDING_PROOF')) return;
  (globalThis as LandingProofGlobal).__studioLandingProof = {
    arm: (checkpoint = 'planned') => {
      armedAt = checkpoint;
    },
    parked: () => held.map((entry) => entry.cwd),
    release: () => {
      armedAt = undefined;
      for (const entry of held.splice(0)) entry.resume();
    },
  };
}

export function holdStartForProof(cwd: string, checkpoint: StartCheckpoint): Promise<void> {
  if (armedAt !== checkpoint || (globalThis as LandingProofGlobal).__studioLandingProof === undefined) return Promise.resolve();
  return new Promise((resume) => {
    held.push({ cwd, resume });
  });
}
