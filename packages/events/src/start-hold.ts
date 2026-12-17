import type { HarnessId } from './models.js';

/** The Project's own agent couldn't run its last turn; `hasLocalAgentApp` says an agent app on this Mac could start the Project instead (ONL-3732). */
export interface StartHold {
  harness: HarnessId;
  reason: 'signed-out' | 'not-installed';
  hasLocalAgentApp: boolean;
}
