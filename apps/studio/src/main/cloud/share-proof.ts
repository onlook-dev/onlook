import { proofSwitchOn } from '../diagnostics/gate.js';
import type { OnlookClient } from './client.js';

type Share = NonNullable<OnlookClient['shareCanvasItem']>;
type RecordedShare = Pick<Parameters<Share>[0], 'kind' | 'nodeId'>;
type ShareFixtureGlobal = typeof globalThis & { __studioShareProof?: { calls(): RecordedShare[] } };

export function shareFixture(): Share | undefined {
  if (!proofSwitchOn('STUDIO_SHARE_PROOF')) return undefined;
  const calls: RecordedShare[] = [];
  (globalThis as ShareFixtureGlobal).__studioShareProof = { calls: () => calls.map((call) => ({ ...call })) };
  return async ({ kind, nodeId }, signal) => {
    signal.throwIfAborted();
    calls.push({ kind, nodeId });
  };
}
